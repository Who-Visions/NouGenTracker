import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { repriceUnpriced } from '../src/reprice.js';
import { clock, fixtureFetch, freshStore } from './helpers.mjs';

const AT = '2026-11-24T04:00:00Z';
const turn = (extra = {}) => ({ model: 'claude-haiku-5-5', provider: 'anthropic', at: AT, input_tokens: 1000, output_tokens: 200, ...extra });
const status = async (store, lane, rid) =>
  (await store.listTurns('o', { lane, limit: 50 })).find((r) => r.request_id === rid)?.status;

async function record(store, lane, rid, t, session_id = 's1') {
  await store.recordTurn('o', { lane, request_id: rid, session_id }, await priceTurn(store, t));
}

test('a turn saved before its price existed is re-priced once the price is read', async () => {
  const store = freshStore();
  await record(store, 'l', 'r1', turn());
  assert.equal(await status(store, 'l', 'r1'), 'unpriced');
  assert.deepEqual(await repriceUnpriced(store), { checked: 1, repriced: 0 }, 'still no price: left alone');
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  assert.deepEqual(await repriceUnpriced(store), { checked: 1, repriced: 1 });
  assert.equal(await status(store, 'l', 'r1'), 'priced');
  assert.deepEqual(await repriceUnpriced(store), { checked: 0, repriced: 0 }, 'nothing left to retry');
});

test('a stored free plan survives re-pricing as shadow cost, not billed spend', async () => {
  const store = freshStore();
  await record(store, 'l', 'r1', turn({ plan: 'meta-free' }));
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  await repriceUnpriced(store);
  assert.equal(await status(store, 'l', 'r1'), 'shadow');
});

test('a legacy row with no plan, in a session that has free-plan turns, is not guessed at', async () => {
  const store = freshStore();
  await record(store, 'l', 'r1', turn());
  await store.db?.exec?.("UPDATE turns SET plan = NULL");
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  await record(store, 'l', 'r2', turn({ plan: 'meta-free' }));
  assert.equal(await status(store, 'l', 'r2'), 'shadow');
  assert.deepEqual(await repriceUnpriced(store), { checked: 0, repriced: 0 });
  assert.equal(await status(store, 'l', 'r1'), 'unpriced');
});

test('an estimated cache split survives re-pricing, still labeled estimated', async () => {
  const store = freshStore();
  await record(store, 'l', 'r1', turn({ cache_read_tokens: 900, cache_estimated: true }));
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  assert.deepEqual(await repriceUnpriced(store), { checked: 1, repriced: 1 });
  assert.equal(await status(store, 'l', 'r1'), 'priced');
  const [row] = await store.listTurns('o', { lane: 'l', limit: 50 });
  assert.equal(row.cache_estimated, 1, 'the stored row re-priced through normalizeTurn keeps the flag');
  assert.equal(row.cache_read_tokens, 900);
});
