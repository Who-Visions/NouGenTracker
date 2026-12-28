// Each piece of usage counts once. The same usage can reach the ledger more than one way: live turns
// from a machine's hook, that machine's daily backfilled as one row per model, or one request filed
// under two lane names. This picks the copy that counts and marks the others in turns.duplicate_of
// (values in migrations/0010_duplicates.sql). Nothing is deleted, and a day is judged again whenever
// one of its rows arrives or changes, so a mark flips when fuller data lands.
import { replacedDaily } from './replacedDailies.js';
import { addDays, easternDay, easternMidnightIso } from './history.js';

const BACKFILL = '-dailies-backfill';
// Lanes that carry a machine's own usage without its name in front. TRCKR_LANE_MACHINES (JSON) adds more.
const LANE_MACHINES = { antigravity: 'blade1tb', phoebus: 'phoebus', 'kushboygroups-mac-mini-claude-code': 'phoebus', 'meta-app': 'meta-app', xoah: 'xoah' };
// One row per day for a runtime, posted under an ordinary lane name.
const DAILY_LANES = { 'xoah-muse': 'xoah' };
// Dailies imported twice: htch-runtime's for Nov 19 to 30, 2026 were meta-app's own, token for token when
// both were first filed (Dave confirmed 2026-12-27). Matched by request id because meta-app has since
// recounted its side. Its Dec 1 to 8 rows never matched, so they still count.
const COPIED_DAILY = { lane: 'htch-runtime-dailies-backfill', of: 'meta-app-dailies-backfill', id: /^dailies:htch-runtime:(2026-11-(?:19|2\d|30)):muse-spark$/ };
// Antigravity's hook has filed a chat per turn (agy-<chat>-t3-<model>) and per step (agy-step-<chat>-s3-<model>).
const AGY_TURN = /^agy-[0-9a-f]{8}-t\d/;
const AGY_STEP = /^agy-step-/;
const chatKey = (r) => JSON.stringify([r.lane, r.session_id]);
// Live turns stand in for a daily once they hold this share of a model's tokens; below it they have gaps.
export const LIVE_COVERS = 0.99;
export const MAX_DAYS = 25;
// Rows can land a little after their received_at was stamped, so each pass looks back this far.
const OVERLAP_MS = 15 * 60000;
// Two copies of one request can land either side of midnight, so a day is matched against this much of
// its neighbours.
export const EDGE_MS = 3600000;

export function laneMachine(lane, extra = {}) {
  if (extra[lane]) return extra[lane];
  if (LANE_MACHINES[lane]) return LANE_MACHINES[lane];
  const own = /^(.+)-(claude-code|codex|agy|antigravity)$/.exec(lane);
  if (own) return own[1];
  return /^phoebus-(sonnet|haiku)/.test(lane) ? 'phoebus' : null;
}

const dailyMachine = (lane) => DAILY_LANES[lane] || (lane.endsWith(BACKFILL) ? lane.slice(0, -BACKFILL.length) : null);

// Which counter a row belongs to. Antigravity is its own: it runs Claude and GPT models too, and
// names them "Claude Opus 4.6 (Thinking)".
function family(r) {
  const m = String(r.model || '');
  if (/(^|-)(antigravity|agy)$/.test(r.lane) || /gemini|antigravity/i.test(m) || /^(Claude|GPT)[ -].*\(/.test(m)) return 'antigravity';
  if (/claude|opus|sonnet|haiku|fable/i.test(m)) return 'anthropic';
  if (/gpt|codex|^o[34]/i.test(m)) return 'openai';
  if (/muse/i.test(m)) return 'meta';
  return r.provider || 'unknown';
}

// "claude-opus-5-5[1m]" is claude-opus-5-5 with a longer context, and lanes differ on writing it.
const baseModel = (m) => String(m).replace(/\[[^\]]*\]$/, '');
// One spelling per model: writers differ on case, dots, "-thinking" and a release date at the end.
const plain = (m) => baseModel(m).toLowerCase().replace(/\./g, '-').replace(/-thinking$/, '').replace(/-\d{8}$/, '');
// Which model a name stands for among the names of one day. "gpt-5" and "gpt-5-mini" are two models,
// but a name with no version ("muse-spark") could be any version of it, so they are weighed together.
const modelKey = (name, names) => names.find((n) => !/\d/.test(n) && (name === n || name.startsWith(`${n}-`))) || name;
const isRollup = (r) => r.status === 'session_rollup' || String(r.request_id).startsWith('rollup:');
const sum = (rows) => rows.reduce((s, r) => s + r.tokens, 0);
const groupBy = (rows, key) => {
  const out = new Map();
  for (const r of rows) {
    const k = key(r);
    if (k !== null) (out.get(k) || out.set(k, []).get(k)).push(r);
  }
  return out;
};

// One owner's rows for one Eastern day in, Map(row id -> duplicate_of) out. Rows for which inDay is false
// are the neighbours' edges: they can be a copy's other half, but are not weighed against the daily.
// stepped holds the chatKey of chats whose steps lie on other days.
export function markDuplicates(rows, extraLanes = {}, inDay = () => true, stepped = []) {
  const marks = new Map();
  const left = () => rows.filter((r) => !isRollup(r) && !marks.has(r.id));
  const machine = (r) => laneMachine(r.lane, extraLanes);
  const keepFirst = (groups, order) => {
    for (const g of groups.values()) {
      const [keep, ...rest] = g.sort((a, b) => order(a, b) || (a.lane < b.lane ? -1 : 1));
      // A session whose only copy is this one still spent it: "session:" keeps it in that session's total.
      const held = new Set([keep.session_id]);
      for (const r of rest) {
        if (r.lane === keep.lane) continue;
        marks.set(r.id, `${held.has(r.session_id) ? 'copy' : 'session'}:${keep.lane}`);
        held.add(r.session_id);
      }
    }
  };
  // Only while the lane it was copied from still has that day, so the usage never drops out altogether.
  for (const r of rows) {
    const day = r.lane === COPIED_DAILY.lane && COPIED_DAILY.id.exec(r.request_id)?.[1];
    if (day && rows.some((o) => o.lane === COPIED_DAILY.of && family(o) === 'meta' && o.tokens > 0 && easternDay(new Date(o.at)) === day)) marks.set(r.id, `copy:${COPIED_DAILY.of}`);
  }
  for (const r of rows) {
    const mark = replacedDaily(r, rows);
    if (mark) marks.set(r.id, mark);
  }
  // An Antigravity chat filed per step counts from its steps alone. A turn is dated when it ended but can
  // hold usage from days before, so weighing the two day by day would count those days twice.
  const chats = new Set(stepped);
  for (const r of rows) if (AGY_STEP.test(r.request_id)) chats.add(chatKey(r));
  for (const r of left()) if (AGY_TURN.test(r.request_id) && chats.has(chatKey(r))) marks.set(r.id, `copy:${r.lane}`);
  // The same request under two lane names of one machine: keep the fuller row, then the tool's own lane.
  const own = (r) => (r.lane.endsWith('-claude-code') ? 0 : 1);
  keepFirst(groupBy(left(), (r) => (machine(r) ? JSON.stringify([machine(r), r.request_id, baseModel(r.model)]) : null)), (a, b) => b.tokens - a.tokens || own(a) - own(b));
  // The same session total under two lanes, equal to the last token: keep the more specific name.
  // A session total's request id ends with its session id; two turns that merely match in size do not.
  keepFirst(groupBy(left(), (r) => (r.session_id && r.tokens && String(r.request_id).endsWith(r.session_id) && !dailyMachine(r.lane) && !machine(r)
    ? JSON.stringify([r.session_id, baseModel(r.model), r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write, r.cost_nano]) : null)), (a, b) => b.lane.length - a.lane.length);
  // Live turns against the daily, model by model: each model counts from the side that holds more of it.
  // Antigravity is weighed whole and always from the daily: its live turns cover only part
  // of the day, and the two name the same models too differently to match.
  const sided = left().filter(inDay).map((r) => ({ r, name: dailyMachine(r.lane) || machine(r), isDaily: !!dailyMachine(r.lane) })).filter((x) => x.name);
  for (const side of groupBy(sided, (x) => JSON.stringify([x.name, family(x.r)])).values()) {
    const whole = family(side[0].r) === 'antigravity';
    const names = [...new Set(side.map((x) => plain(x.r.model)))].sort((a, b) => a.length - b.length);
    for (const g of groupBy(side, (x) => (whole ? '' : modelKey(plain(x.r.model), names))).values()) {
      const d = g.filter((x) => x.isDaily).map((x) => x.r);
      const l = g.filter((x) => !x.isDaily).map((x) => x.r);
      if (!d.length || !l.length) continue;
      const liveWins = !whole && sum(l) >= LIVE_COVERS * sum(d);
      for (const r of liveWins ? d : l) marks.set(r.id, `${liveWins ? 'live' : 'daily'}:${g[0].name}`);
    }
  }
  return marks;
}

// One pass of the cron: judge the days that changed since the last one, newest first, at most maxDays.
export async function dedupeTurns(store, { now = () => new Date(), maxDays = MAX_DAYS, extraLanes = {} } = {}) {
  const at = now();
  const state = (await store.dedupeState()) || { through: '', pending: [] };
  const todo = new Set(state.pending);
  for (const r of await store.hoursReceivedSince(state.through)) {
    const hour = Date.parse(`${r.hour}:00:00Z`);
    for (const t of [hour - EDGE_MS, hour + 3600000 + EDGE_MS - 1]) todo.add(`${easternDay(new Date(t))} ${r.owner}`);
  }
  // Steps can arrive after the day of the turn they replace was judged.
  for (const r of await store.turnHoursOfNewSteps(state.through)) todo.add(`${easternDay(new Date(r.at))} ${r.owner}`);
  // Days a row moved away from: nothing left there carries a new received_at.
  const requeued = await store.requeuedDays();
  for (const r of requeued) todo.add(r.item);
  const queue = [...todo].sort().reverse();
  let changed = 0;
  for (const item of queue.slice(0, maxDays)) {
    const day = item.slice(0, 10);
    const owner = item.slice(11);
    const [from, to] = [day, addDays(day, 1)].map((d) => Date.parse(easternMidnightIso(d)));
    const rows = await store.dedupeRows(owner, new Date(from - EDGE_MS).toISOString(), new Date(to + EDGE_MS).toISOString());
    const inDay = (r) => Date.parse(r.at) >= from && Date.parse(r.at) < to;
    const chats = [...new Set(rows.filter((r) => AGY_TURN.test(r.request_id)).map((r) => r.session_id))];
    const stepped = chats.length ? (await store.steppedChats(owner, chats)).map(chatKey) : [];
    const marks = markDuplicates(rows, extraLanes, inDay, stepped);
    const updates = groupBy(rows.filter((r) => inDay(r) && (marks.get(r.id) || null) !== r.duplicate_of), (r) => marks.get(r.id) || '');
    for (const [mark, list] of updates) {
      await store.markDuplicateOf(list.map((r) => r.id), mark || null);
      changed += list.length;
    }
  }
  const pending = queue.slice(maxDays);
  await store.saveDedupeState({ through: new Date(at.getTime() - OVERLAP_MS).toISOString(), pending });
  await store.clearRequeued(requeued);
  return { days: Math.min(queue.length, maxDays), changed, pending: pending.length };
}
