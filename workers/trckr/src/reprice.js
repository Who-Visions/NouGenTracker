// Re-price turns that were saved before their model had a price. A turn recorded while a provider
// page was unreadable, or before a model alias existed, used to stay "unpriced" forever, so spend
// read low until someone noticed. The cron retries them; a turn that still has no price is left as is.
import { priceTurn } from './engine.js';

export async function repriceUnpriced(store, { limit = 200 } = {}) {
  const rows = await store.listRepriceable(limit);
  let repriced = 0;
  const tried = [];
  for (const r of rows) {
    const p = await priceTurn(store, r);
    if (p.status === 'unpriced' || p.status === 'quarantined' || p.status === r.status) {
      tried.push(r.id);
      continue;
    }
    await store.recordTurn(r.owner, { lane: r.lane, request_id: r.request_id, session_id: r.session_id, client: r.client }, p);
    repriced++;
  }
  if (tried.length && store.markRepriceTried) await store.markRepriceTried(tried);
  return { checked: rows.length, repriced };
}
