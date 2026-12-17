import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { repriceUnpriced } from '../src/reprice.js';
import { FIXTURE_PAGES, clock, fixture, fixtureFetch, freshStore } from './helpers.mjs';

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

test('a budget rollup is re-priced at the base tier, not as one long-context prompt', async () => {
  const store = freshStore();
  const t = turn({ input_tokens: 200000, output_tokens: 0 });
  await store.recordTurn('o', { lane: 'l', request_id: 'rollup:s1', session_id: 's1' }, await priceTurn(store, { ...t, rollup: true }));
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  await repriceUnpriced(store);
  const row = (await store.listTurns('o', { lane: 'l' })).find((r) => r.request_id === 'rollup:s1');
  const base = await priceTurn(store, { ...t, rollup: true });
  assert.equal(Number(row.cost_nano), Number(base.cost_nano));
  assert.ok(Number(base.cost_nano) < Number((await priceTurn(store, t)).cost_nano), 'the long-context tier would cost more');
});

test('a model missing from the read at the turn is priced from a later read that lists it', async () => {
  const store = freshStore();
  const ANTH = 'https://platform.claude.com/docs/en/about-claude/pricing.md';
  const without = () => fixture(FIXTURE_PAGES[ANTH]).split('\n').filter((l) => !l.includes('Haiku 5.5')).join('\n');
  await refreshAll(store, { fetchImpl: fixtureFetch({ ...FIXTURE_PAGES, [ANTH]: without }), now: clock('2026-11-24T03:00:00Z') });
  await record(store, 'l', 'r1', turn());
  assert.equal(await status(store, 'l', 'r1'), 'unpriced');
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T05:00:00Z') });
  assert.equal((await repriceUnpriced(store)).repriced, 1);
  const row = (await store.listTurns('o', { lane: 'l' })).find((r) => r.request_id === 'r1');
  assert.equal(row.status, 'priced');
  assert.equal(row.at, new Date(AT).toISOString(), 'the turn keeps its own time');
});

test('turns that can never be priced do not starve the ones behind them', async () => {
  const store = freshStore();
  for (let i = 0; i < 3; i++) await record(store, 'l', `bad${i}`, turn({ model: 'no-such-model', at: '2026-11-24T01:00:00Z' }));
  await record(store, 'l', 'good', turn());
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  assert.deepEqual(await repriceUnpriced(store, { limit: 3 }), { checked: 3, repriced: 0 });
  assert.deepEqual(await repriceUnpriced(store, { limit: 3 }), { checked: 3, repriced: 1 });
  assert.equal(await status(store, 'l', 'good'), 'priced');
});

test('a later read prices the turn at the band for its own date, not the date of the read', async () => {
  const store = freshStore();
  const GEM = Object.keys(FIXTURE_PAGES).find((u) => FIXTURE_PAGES[u].startsWith('gemini'));
  const without = () => fixture(FIXTURE_PAGES[GEM]).replaceAll('gemini-4-carbon', 'gemini-4-absent').replaceAll('Gemini 4 Carbon', 'Gemini 4 Absent');
  await refreshAll(store, { fetchImpl: fixtureFetch({ ...FIXTURE_PAGES, [GEM]: without }), now: clock('2026-11-30T00:00:00Z') });
  const t = { provider: 'google', model: 'gemini-4-carbon', at: '2026-11-30T12:00:00Z', input_tokens: 1_000_000, output_tokens: 0 };
  await record(store, 'g', 'r1', t);
  assert.equal(await status(store, 'g', 'r1'), 'unpriced');
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-12-02T00:00:00Z') });
  assert.equal((await repriceUnpriced(store, { now: () => new Date('2026-12-02T01:00:00Z') })).repriced, 1);
  const row = (await store.listTurns('o', { lane: 'g' })).find((r) => r.request_id === 'r1');
  assert.equal(row.cost_usd, 2, 'the Nov 30 band, published at $2, not the Dec 1 rate');
});

test('turns that never price cannot starve newer ones: least recently tried goes first', async () => {
  const store = freshStore();
  // Two old turns no page will ever list, then a newer one whose price appears later.
  await record(store, 'l', 'old1', turn({ model: 'never-listed-a', at: '2026-11-20T00:00:00Z' }));
  await record(store, 'l', 'old2', turn({ model: 'never-listed-b', at: '2026-11-21T00:00:00Z' }));
  await record(store, 'l', 'new', turn());
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  assert.deepEqual(await repriceUnpriced(store, { limit: 2 }), { checked: 2, repriced: 0 }, 'oldest two first, both hopeless');
  assert.deepEqual(await repriceUnpriced(store, { limit: 2 }), { checked: 2, repriced: 1 }, 'untried turn now goes first');
  assert.equal(await status(store, 'l', 'new'), 'priced');

});
