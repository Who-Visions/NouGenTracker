// Budget enforcement. Each session registers a dollar cap and a stop rule; every check prices the
// session's real token usage at list price (per-turn rows, or one cumulative rollup) and answers
// ok | warn | over. Who hears what (Dave's call): the spending session itself gets the warning at
// warn_pct, through its own check, so it can wrap up and write a handoff shard. Only a session at
// its cap raises an 'over' alert to the coordinator. Nobody pings the human at 80%.
import { checkCacheRange } from './cacheRange.js';
import { priceTurn } from './engine.js';
import { fmtUsd } from './pricing/core.js';

const NANO = 1e9;
const usd = (nano) => fmtUsd(Number(nano) / NANO);
const MAX_CAP_USD = 10000;

// A placeholder a box's default cap carried ("default-session", "default", "session"): not a name.
export const isPlaceholderLabel = (label) => !label || /^(default([-_ ]?session)?|session|untitled)$/i.test(String(label).trim());

// Where the money goes, from the session's own rows. 'local': a Claude Code / Codex box on Dave's
// plan (lane <host>-claude-code or <host>-codex, or every row a $0 local runtime) logs list price
// as power numbers with no stop. 'free': every row a free plan's shadow price. 'cloud': real dollars,
// the only scope a cap stops ("Caps on cloud only", Dec 2).
export function budgetScope(meta) {
  if (!meta || !meta.turns) return 'cloud';
  if (meta.local_turns === meta.turns) return 'local';
  if (meta.shadow_turns === meta.turns) return 'free';
  const box = (l) => /-(claude-code|codex)$/.test(l || '') && !/(^|-)(cloud|duet|web)(-|$)/.test(l);
  if (meta.lanes.length && meta.lanes.every(box)) return 'local';
  return 'cloud';
}

export function derivedLabel(session_id, meta) {
  const sid = String(session_id);
  const short = sid.length > 12 ? sid.slice(0, 8) : sid;
  const who = [meta?.lane, meta?.client && meta.client !== meta?.lane ? meta.client : null].filter(Boolean).join(' ');
  return who ? `${who} ${short}` : sid;
}

export function budgetText(b) {
  if (!b) return '';
  const head = `${b.label ? `${b.label}: ` : ''}${usd(b.spent_nano)} of ${usd(b.cap_nano)} (${b.pct}%)`;
  const est = b.estimated_usd ? ` ${usd(Math.round(b.estimated_usd * NANO))} of it estimated (${usd(Math.round(b.estimated_low_usd * NANO))} to ${usd(Math.round(b.estimated_high_usd * NANO))}), not billed yet.` : '';
  const gap = `${b.unpriced ? ` ${b.unpriced} turn(s) unpriced, so real spend is higher.` : ''}${est}`;
  if (b.state === 'over') return `OVER BUDGET. ${head}. Stop now: no more model calls. Stop rule: ${b.stop_rule || 'stop at cap'}.${gap}`;
  if (b.state === 'warn') return `Budget warning. ${head}, ${usd(b.remaining_nano)} left. Wrap up: finish the current step, write a handoff shard, and report.${gap}`;
  if (b.state === 'closed') return `Budget closed. ${head}.`;
  if (b.state === 'local') return `Local plan box, no stop (caps on cloud only). ${head} at list price.${gap}`;
  if (b.state === 'free') return `Free plan, no stop. ${head} at shadow price, $0 billed.${gap}`;
  return `Budget ok. ${head}, ${usd(b.remaining_nano)} left.${gap}`;
}

export function createBudgets({ store, now = () => new Date().toISOString() }) {
  function shape(row, spend, meta) {
    const cap = Number(row.cap_nano);
    const spent = spend.spent_nano;
    const pct = cap > 0 ? Math.floor((spent * 100) / cap) : 100;
    const scope = budgetScope(meta);
    let state = row.state === 'closed' ? 'closed' : spent >= cap ? 'over' : pct >= row.warn_pct ? 'warn' : 'ok';
    // Caps on cloud only: a local plan box or a free plan past its cap reads 'local' / 'free', never a stop.
    if (scope !== 'cloud' && (state === 'over' || state === 'warn')) state = scope;
    const placeholder = isPlaceholderLabel(row.label);
    return {
      session_id: row.session_id,
      label: placeholder ? derivedLabel(row.session_id, meta) : row.label,
      label_derived: placeholder,
      lane: meta?.lane || null,
      client: meta?.client || null,
      scope,
      state,
      stop: state === 'over',
      warn: state === 'warn',
      spent_nano: spent,
      cap_nano: cap,
      remaining_nano: Math.max(0, cap - spent),
      spent_usd: Number((spent / NANO).toFixed(6)),
      shadow_usd: Number(((meta?.shadow_nano || 0) / NANO).toFixed(6)),
      actual_usd: Number((Math.max(0, spent - (meta?.shadow_nano || 0)) / NANO).toFixed(6)),
      // The cap counts all spend, estimates included; these split what is billed from what is estimated.
      billed_usd: Number((Math.max(0, spent - (spend.estimated_nano || 0) - (meta?.shadow_nano || 0)) / NANO).toFixed(6)),
      estimated_usd: Number(((spend.estimated_nano || 0) / NANO).toFixed(6)),
      estimated_low_usd: Number(((spend.estimated_low_nano || 0) / NANO).toFixed(6)),
      estimated_high_usd: Number(((spend.estimated_high_nano || 0) / NANO).toFixed(6)),
      cap_usd: cap / NANO,
      pct,
      warn_pct: row.warn_pct,
      stop_rule: row.stop_rule || null,
      unpriced: spend.unpriced,
      turns: spend.turns,
      last_turn_at: spend.last_at,
    };
  }

  // Re-price and move the state; a threshold crossing records one event.
  async function evaluate(owner, session_id) {
    const row = await store.getBudget(owner, session_id);
    if (!row) return null;
    const spend = await store.sessionSpend(owner, session_id);
    const meta = store.sessionMeta ? await store.sessionMeta(owner, session_id) : null;
    const b = shape(row, spend, meta);
    const at = now();
    const crossed = b.state !== row.state && (b.state === 'warn' || b.state === 'over') && !(row.state === 'over' && b.state === 'warn');
    await store.saveBudgetState(owner, session_id, { state: b.state, spent_nano: b.spent_nano, unpriced: b.unpriced, warned_at: crossed && b.state === 'warn' ? at : null, over_at: crossed && b.state === 'over' ? at : null }, at);
    if (crossed) await store.addBudgetEvent(owner, session_id, b.state, b.spent_nano, b.cap_nano, at);
    return b;
  }

  async function set(owner, a) {
    const session_id = String(a.session_id || '').trim().slice(0, 200);
    const cap = Number(a.cap_usd);
    if (!session_id) throw new Error('session_id is required');
    if (!(cap > 0 && cap <= MAX_CAP_USD)) throw new Error(`cap_usd must be above 0 and at most ${MAX_CAP_USD}`);
    const warn_pct = Math.min(99, Math.max(1, Math.round(Number(a.warn_pct || 80))));
    const at = now();
    await store.upsertBudget(owner, { session_id, label: a.label ? String(a.label).slice(0, 120) : null, cap_nano: Math.round(cap * NANO), warn_pct, stop_rule: a.stop_rule ? String(a.stop_rule).slice(0, 300) : null }, at);
    await store.addBudgetEvent(owner, session_id, 'set', 0, Math.round(cap * NANO), at);
    return evaluate(owner, session_id);
  }

  async function close(owner, session_id) {
    const row = await store.getBudget(owner, session_id);
    if (!row) return null;
    const at = now();
    await store.saveBudgetState(owner, session_id, { state: 'closed', spent_nano: row.spent_nano, unpriced: row.unpriced }, at);
    await store.addBudgetEvent(owner, session_id, 'closed', row.spent_nano, row.cap_nano, at);
    const b = { ...(await evaluate(owner, session_id)), state: 'closed', stop: true, warn: false };
    // A closed budget is a receipt (built vs burned): one per session, re-closing does not add another.
    if (store.recordReceipts) {
      await store.recordReceipts(owner, [{ session_id, kind: 'budget_closed', ref: `budget:${session_id}`, title: `${b.label || session_id} closed at ${usd(b.spent_nano)} of ${usd(b.cap_nano)}`, at, source: 'trckr-budget' }]);
    }
    return b;
  }

  // Cumulative usage for the whole session (e.g. a cloud session's own usage block), priced at list
  // price and kept as one rollup row that is overwritten on each report. Prompt-size tiers are per
  // request, so a total is priced at the base tier: a floor when some requests ran long-context.
  async function rollup(owner, session_id, u, lane) {
    if (!u?.model) throw new Error('usage.model is required');
    checkCacheRange(u);
    const p = await priceTurn(store, { ...u, rollup: true });
    await store.recordTurn(owner, { lane: String(lane || u.lane || 'session').slice(0, 80), request_id: `rollup:${session_id}`, session_id, client: u.client ? String(u.client).slice(0, 60) : null }, p);
    return p;
  }

  // Model-free watcher (cron): re-check every open budget, then push unsent 'over' alerts.
  async function watch({ alertUrl, alertToken, alertOwner = null, fetchImpl = fetch } = {}) {
    let checked = 0;
    for (const owner of await store.budgetOwners()) {
      for (const row of await store.listBudgets(owner, { active: true, limit: 500 })) {
        await evaluate(owner, row.session_id);
        checked++;
      }
    }
    const alerts = await store.pendingBudgetAlerts(50, alertOwner);
    let sent = 0;
    if (alertUrl && alerts.length) {
      const body = {
        source: 'nougen-trckr',
        kind: 'budget_over',
        alerts: alerts.map((e) => ({ session_id: e.session_id, label: e.label, spent_usd: Number(e.spent_nano) / NANO, cap_usd: Number(e.cap_nano) / NANO, stop_rule: e.stop_rule, at: e.at, text: `${e.label || e.session_id} hit its ${usd(e.cap_nano)} cap at ${usd(e.spent_nano)} and was told to stop.` })),
      };
      try {
        const res = await fetchImpl(alertUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...(alertToken ? { authorization: `Bearer ${alertToken}` } : {}) }, body: JSON.stringify(body) });
        if (res.ok) {
          await store.markBudgetAlerts(alerts.map((e) => e.id), now());
          sent = alerts.length;
        }
      } catch {
        // Left unsent; the next run retries.
      }
    }
    return { checked, alerts: alerts.length, sent };
  }

  return { evaluate, set, close, rollup, watch };
}
