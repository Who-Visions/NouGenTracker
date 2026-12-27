// Built vs burned. AIs tokenize everything they do, so Trckr measures a session's worth in tokens
// and turns it into a bill a human can read: what the session burned (its spend, billed and
// estimated kept apart, shadow shown on its own) against what it built (the receipts it left:
// merged PRs, deploys, shards captured, budgets closed, pushed commits). Receipts arrive from hooks
// that discover them in transcripts (POST /v1/receipts, trckr_receipt) and from the budget closer.
import { fmtUsd } from './pricing/core.js';
import { derivedLabel, isPlaceholderLabel } from './budget.js';

export const RECEIPT_KINDS = ['pr_merged', 'deploy', 'shard', 'budget_closed', 'commit', 'other'];
const LABELS = {
  pr_merged: ['PR merged', 'PRs merged'],
  deploy: ['deploy', 'deploys'],
  shard: ['shard captured', 'shards captured'],
  budget_closed: ['budget closed', 'budgets closed'],
  commit: ['commit pushed', 'commits pushed'],
  other: ['other receipt', 'other receipts'],
};
export const MAX_RECEIPTS = 500;

// One receipt from a caller, checked and trimmed. Throws with a readable reason.
export function normalizeReceipt(r, { session_id, source } = {}) {
  if (!r || typeof r !== 'object') throw new Error('a receipt must be an object');
  const sid = String(r.session_id || session_id || '').trim().slice(0, 200);
  if (!sid) throw new Error('session_id is required');
  const kind = String(r.kind || '').trim();
  if (!RECEIPT_KINDS.includes(kind)) throw new Error(`kind must be one of ${RECEIPT_KINDS.join(', ')}`);
  const ref = String(r.ref ?? '').trim().slice(0, 300);
  if (!ref) throw new Error('ref is required (sha, deploy id, shard id or url)');
  const at = r.at ? new Date(r.at) : new Date();
  if (Number.isNaN(at.getTime())) throw new Error('at must be an ISO 8601 time');
  return { session_id: sid, kind, ref, title: r.title ? String(r.title).slice(0, 200) : null, at: at.toISOString(), source: String(r.source || source || '').slice(0, 80) || null };
}

const round = (v) => Number((v || 0).toFixed(6));

// Bill style: cents once there is a cent to show, the precise figure below that.
export const bill = (v) => (v >= 0.01 ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : fmtUsd(v || 0));

export function burnedFrom(tot) {
  if (!tot) return { usd: 0, billed_usd: 0, estimated_usd: 0, estimated_low_usd: 0, estimated_high_usd: 0, shadow_usd: 0, turns: 0, unpriced: 0 };
  return {
    usd: round((tot.billed_cost_usd || 0) + (tot.estimated_cost_usd || 0)),
    billed_usd: round(tot.billed_cost_usd),
    estimated_usd: round(tot.estimated_cost_usd),
    estimated_low_usd: round(tot.estimated_low_usd),
    estimated_high_usd: round(tot.estimated_high_usd),
    shadow_usd: round(tot.shadow_cost_usd),
    turns: tot.turns || 0,
    unpriced: tot.unpriced || 0,
  };
}

// "8 PRs merged, 2 deploys", ordered by the kinds list; "nothing built yet" when empty.
export function builtText(counts) {
  const parts = RECEIPT_KINDS.filter((k) => counts?.[k]).map((k) => `${counts[k]} ${LABELS[k][counts[k] === 1 ? 0 : 1]}`);
  return parts.length ? parts.join(', ') : 'nothing built yet';
}

// "$10.07 burned, 8 PRs merged, 2 deploys" with the estimate and shadow split out when present.
export function builtBurnedText(b) {
  const est = b.burned.estimated_usd ? ` (${bill(b.burned.billed_usd)} billed, ${bill(b.burned.estimated_usd)} est.)` : '';
  const shadow = b.burned.shadow_usd ? `, ${bill(b.burned.shadow_usd)} shadow` : '';
  return `${bill(b.burned.usd)} burned${est}${shadow}, ${builtText(b.built.counts)}`;
}

const total = (counts) => Object.values(counts || {}).reduce((a, n) => a + n, 0);

export async function builtBurned(store, owner, session_id, { cache } = {}) {
  const [tot] = await store.usage(owner, { group_by: 'session', session_id, cache });
  // Counts and total come from the full aggregate; the receipt list stays capped for display.
  const receipts = await store.listReceipts(owner, session_id);
  const counts = (await store.receiptCounts(owner, [session_id]))[session_id] || {};
  const out = { session_id, burned: burnedFrom(tot), built: { total: total(counts), counts, receipts } };
  return { ...out, text: builtBurnedText(out) };
}

// A readable name: the budget's label, else the busiest lane and client plus the short id.
async function labelFor(store, owner, session_id) {
  const budget = store.getBudget ? await store.getBudget(owner, session_id) : null;
  if (budget && !isPlaceholderLabel(budget.label)) return budget.label;
  return derivedLabel(session_id, store.sessionMeta ? await store.sessionMeta(owner, session_id) : null);
}

// The last `days` days' top sessions by burn, each with its built counts.
export async function topBuiltBurned(store, owner, { days = 7, limit = 10, now = Date.now() } = {}) {
  const since = new Date(now - days * 86400000).toISOString();
  const rows = (await store.usage(owner, { group_by: 'session', since, per_session: true })).filter((r) => r.key && r.key !== '-');
  const ranked = rows.map((r) => ({ session_id: r.key, burned: burnedFrom(r), last_at: r.last_at }))
    .sort((a, b) => b.burned.usd - a.burned.usd || b.burned.shadow_usd - a.burned.shadow_usd)
    .slice(0, Math.min(Math.max(1, limit), 50));
  const counts = await store.receiptCounts(owner, ranked.map((r) => r.session_id));
  const sessions = [];
  for (const r of ranked) {
    const b = { ...r, label: await labelFor(store, owner, r.session_id), built: { total: total(counts[r.session_id]), counts: counts[r.session_id] || {} } };
    sessions.push({ ...b, text: builtBurnedText(b) });
  }
  return { since, days, sessions };
}
