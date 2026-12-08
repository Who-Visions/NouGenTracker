// Re-price turns that were saved before their model had a price. A turn recorded while a provider
// page was unreadable, or before a model alias existed, used to stay "unpriced" forever, so spend
// read low until someone noticed. The cron retries them; a turn that still has no price is left as is.
import { priceTurn } from './engine.js';

const unpriced = (p) => p.status === 'unpriced' || p.status === 'quarantined';

export async function repriceUnpriced(store, { limit = 200, now = () => new Date() } = {}) {
  const rows = await store.listRepriceable(limit);
  let repriced = 0;
  const tried = [];
  for (const r of rows) {
    // A budget rollup (request_id "rollup:<session>") is cumulative usage: it prices at the base
    // tier, exactly as budget.js prices it, never as one giant prompt.
    const turn = { ...r, rollup: String(r.request_id || '').startsWith('rollup:') };
    let p = await priceTurn(store, turn);
    if (unpriced(p)) {
      // The page read at the turn's time may simply not have listed the model yet: a later read
      // that does is the best published rate there is. The turn keeps its own date for the price band.
      const later = await priceTurn(store, { ...turn, snapshot_at: now().toISOString() });
      if (!unpriced(later)) {
        p = { ...later, reason: 'priced from a page read after the turn: the read at the turn did not list this model' };
      }
    }
    if (unpriced(p) || p.status === r.status) {
      tried.push(r.id);
      await store.markRepriceChecked(r.id, now().toISOString());
      continue;
    }
    await store.recordTurn(r.owner, { lane: r.lane, request_id: r.request_id, session_id: r.session_id, client: r.client, accounting: r.accounting, unknown: r.unknown_json ? JSON.parse(r.unknown_json) : [], cost_low_nano: r.cost_low_nano ?? null, cost_high_nano: r.cost_high_nano ?? null }, p);
    repriced++;
  }
  if (tried.length && store.markRepriceTried) await store.markRepriceTried(tried);
  return { checked: rows.length, repriced };
}
