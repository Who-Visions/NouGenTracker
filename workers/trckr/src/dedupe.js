// Each piece of usage counts once. The same usage can reach the ledger more than one way: live turns
// from a machine's hook, that machine's daily backfilled as one row per model, or one request filed
// under two lane names. This picks the copy that counts and marks the others in turns.duplicate_of
// (values in migrations/0010_duplicates.sql). Nothing is deleted, and a day is judged again whenever
// one of its rows arrives or changes, so a mark flips when fuller data lands.
import { addDays, easternDay, easternMidnightIso } from './history.js';

const BACKFILL = '-dailies-backfill';
// Lanes that carry a machine's own usage without its name in front. TRCKR_LANE_MACHINES (JSON) adds more.
const LANE_MACHINES = { antigravity: 'blade1tb', phoebus: 'phoebus', 'kushboygroups-mac-mini-claude-code': 'phoebus', 'meta-app': 'meta-app', xoah: 'xoah' };
// One row per day for a runtime, posted under an ordinary lane name.
const DAILY_LANES = { 'xoah-muse': 'xoah' };
// Live turns stand in for a daily once they hold this share of its tokens; below it they have gaps.
export const LIVE_COVERS = 0.99;
export const MAX_DAYS = 25;
// Rows can land a little after their received_at was stamped, so each pass looks back this far.
const OVERLAP_MS = 15 * 60000;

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
// Do two names mean one model? Writers differ on case, dots, "-thinking" and how much version they
// give: "muse-spark", "muse-spark-1.3" and "muse-spark-1-3" are one.
const plain = (m) => baseModel(m).toLowerCase().replace(/\./g, '-').replace(/-thinking$/, '');
const sameModel = (a, b) => a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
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

// One owner's rows for one Eastern day in, Map(row id -> duplicate_of) out.
export function markDuplicates(rows, extraLanes = {}) {
  const marks = new Map();
  const left = () => rows.filter((r) => !isRollup(r) && !marks.has(r.id));
  const machine = (r) => laneMachine(r.lane, extraLanes);
  const keepFirst = (groups, order) => {
    for (const g of groups.values()) {
      const [keep, ...rest] = g.sort((a, b) => order(a, b) || (a.lane < b.lane ? -1 : 1));
      for (const r of rest) if (r.lane !== keep.lane) marks.set(r.id, `copy:${keep.lane}`);
    }
  };
  // The same request under two lane names of one machine: keep the fuller row, then the tool's own lane.
  const own = (r) => (r.lane.endsWith('-claude-code') ? 0 : 1);
  keepFirst(groupBy(left(), (r) => (machine(r) ? JSON.stringify([machine(r), r.request_id, baseModel(r.model)]) : null)), (a, b) => b.tokens - a.tokens || own(a) - own(b));
  // The same session total under two lanes, equal to the last token: keep the more specific name.
  // A session total's request id ends with its session id; two turns that merely match in size do not.
  keepFirst(groupBy(left(), (r) => (r.session_id && r.tokens && String(r.request_id).endsWith(r.session_id) && !dailyMachine(r.lane) && !machine(r)
    ? JSON.stringify([r.session_id, baseModel(r.model), r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write, r.cost_nano]) : null)), (a, b) => b.lane.length - a.lane.length);
  // Live turns against the daily for the same machine and counter.
  const live = groupBy(left(), (r) => (!dailyMachine(r.lane) && machine(r) ? JSON.stringify([machine(r), family(r)]) : null));
  const daily = groupBy(left(), (r) => (dailyMachine(r.lane) ? JSON.stringify([dailyMachine(r.lane), family(r)]) : null));
  for (const [k, d] of daily) {
    const l = live.get(k);
    if (!l) continue;
    const [name, fam] = JSON.parse(k);
    // Live Antigravity turns are local estimates of part of the day; its daily is the fuller count.
    const liveWins = fam !== 'antigravity' && sum(l) >= LIVE_COVERS * sum(d);
    const [kept, dropped] = liveWins ? [l, d] : [d, l];
    // A model the kept side never saw is missing from it, not repeated, so it still counts. Antigravity
    // is all or nothing: its live lane and its daily name the same models too differently to match.
    const seen = [...new Set(kept.map((r) => plain(r.model)))];
    const repeated = (r) => fam === 'antigravity' || seen.some((m) => sameModel(m, plain(r.model)));
    for (const r of dropped.filter(repeated)) marks.set(r.id, `${liveWins ? 'live' : 'daily'}:${name}`);
  }
  return marks;
}

// One pass of the cron: judge the days that changed since the last one, newest first, at most maxDays.
export async function dedupeTurns(store, { now = () => new Date(), maxDays = MAX_DAYS, extraLanes = {} } = {}) {
  const at = now();
  const state = (await store.dedupeState()) || { through: '', pending: [] };
  const todo = new Set(state.pending);
  for (const r of await store.hoursReceivedSince(state.through)) todo.add(`${easternDay(new Date(`${r.hour}:00:00Z`))} ${r.owner}`);
  // Days a row moved away from: nothing left there carries a new received_at.
  const requeued = await store.requeuedDays();
  for (const r of requeued) todo.add(r.item);
  const queue = [...todo].sort().reverse();
  let changed = 0;
  for (const item of queue.slice(0, maxDays)) {
    const day = item.slice(0, 10);
    const owner = item.slice(11);
    const rows = await store.dedupeRows(owner, easternMidnightIso(day), easternMidnightIso(addDays(day, 1)));
    const marks = markDuplicates(rows, extraLanes);
    const updates = groupBy(rows.filter((r) => (marks.get(r.id) || null) !== r.duplicate_of), (r) => marks.get(r.id) || '');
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
