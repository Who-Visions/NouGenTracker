import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builtBurned } from '../src/builtburned.js';
import { checkCacheRange, viewRow } from '../src/cacheRange.js';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { clock, freshStore } from './helpers.mjs';

const MUSE = { provider: 'meta', model: 'muse-spark-1.3', at: '2026-12-05T15:00:00Z', input_tokens: 1_000_000, output_tokens: 0 };
const RANGE = { cache_read_low_tokens: 600_000, cache_read_high_tokens: 900_000 };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

async function loaded() {
  const store = freshStore();
  await refreshAll(store, { only: 'meta', fetchImpl: async () => new Response('', { status: 404 }), now: clock('2026-12-04T22:30:00Z') });
  return store;
}

test('a Muse turn needs both ends, and they must be possible', () => {
  assert.throws(() => checkCacheRange(MUSE), /need both cache_read_low_tokens and cache_read_high_tokens/);
  assert.throws(() => checkCacheRange({ ...MUSE, provider: undefined }), /need both/);
  assert.throws(() => checkCacheRange({ ...MUSE, cache_read_low_tokens: 1 }), /cache_read_high_tokens is missing/);
  assert.throws(() => checkCacheRange({ ...MUSE, cache_read_high_tokens: 1 }), /cache_read_low_tokens is missing/);
  assert.throws(() => checkCacheRange({ ...MUSE, cache_read_low_tokens: 9, cache_read_high_tokens: 8 }), /is above/);
  assert.throws(() => checkCacheRange({ ...MUSE, ...RANGE, cache_read_high_tokens: 1_000_001 }), /whole input/);
  assert.throws(() => checkCacheRange({ ...MUSE, ...RANGE, cache_read_low_tokens: -1 }), /whole number/);
  assert.throws(() => checkCacheRange({ ...MUSE, ...RANGE, cache_read_low_tokens: 1.5 }), /whole number/);
  assert.throws(() => checkCacheRange({ ...MUSE, input_tokens: 10, cache_read_tokens: -10 }), /need both/);
  checkCacheRange({ ...MUSE, ...RANGE });
  // A split that was already taken out of the input counts toward the same whole.
  checkCacheRange({ ...MUSE, input_tokens: 100_000, cache_read_tokens: 900_000, ...RANGE });
});

test('measured caches and empty turns are not asked for a range', () => {
  checkCacheRange({ provider: 'anthropic', model: 'claude-opus-5-5', input_tokens: 10 });
  checkCacheRange({ provider: 'openrouter', model: 'meta/muse-spark-1.3', input_tokens: 10 });
  checkCacheRange({ ...MUSE, input_tokens: 0 });
});

test('a ranged turn is priced at both ends', async () => {
  const p = await priceTurn(await loaded(), { ...MUSE, ...RANGE });
  assert.equal(p.turn.input_tokens, 100_000);
  assert.equal(p.turn.cache_read_tokens, 900_000);
  assert.equal(p.turn.cache_estimated, true);
  near(p.cost_usd, 0.26); // 100k * $1.25 + 900k * $0.15
  near(p.cache_range.low_cost_usd, 0.59); // 400k * $1.25 + 600k * $0.15
  near(p.cache_range.low_hit_rate, 0.6);
  near(p.cache_range.high_hit_rate, 0.9);
});

test('the low end costs exactly what a turn sent with that split costs', async () => {
  const store = await loaded();
  const ranged = await priceTurn(store, { ...MUSE, input_tokens: 4, cache_read_low_tokens: 3, cache_read_high_tokens: 4 });
  const split = await priceTurn(store, { ...MUSE, input_tokens: 1, cache_read_tokens: 3 });
  assert.equal(ranged.cost_cache_low_nano, String(split.cost_nano));
});

test('usage reads either end, and the cold total is the same in both', async () => {
  const store = await loaded();
  const save = async (id, t) => store.recordTurn('dave', { lane: 'muse', request_id: id, session_id: 's' }, await priceTurn(store, t));
  await save('ranged', { ...MUSE, ...RANGE });
  await save('single', { ...MUSE, input_tokens: 500_000, cache_read_tokens: 500_000 }); // a row from before the range
  const read = async (cache) => (await store.usage('dave', { group_by: 'model', cache }))[0];
  const [high, low, plain] = [await read('high'), await read('low'), await read(undefined)];
  assert.equal(high.cache_read, 1_400_000);
  assert.equal(low.cache_read, 1_100_000);
  assert.equal(plain.cache_read, high.cache_read, 'high is the default');
  assert.equal(high.total_tokens, low.total_tokens);
  near((await builtBurned(store, 'dave', 's', { cache: 'low' })).burned.usd, 1.29);
  near(high.cost_usd, 0.96);
  near(low.cost_usd, 1.29);
  near(high.cost_usd + high.cache_savings_usd, low.cost_usd + low.cache_savings_usd);
  for (const r of [high, low]) {
    near(r.cache_hit_rate_low, 0.55);
    near(r.cache_hit_rate_high, 0.7);
    near(r.cost_cache_low_usd, 1.29);
    near(r.cost_cache_high_usd, 0.96);
    assert.equal(r.cache_ranged_turns, 1);
  }
  await assert.rejects(read('middle'), /cache must be high or low/);
});

test('re-pricing a stored ranged row changes nothing, and a view of it adds up', async () => {
  const store = await loaded();
  const meta = { lane: 'muse', request_id: 'r', session_id: 's' };
  await store.recordTurn('dave', meta, await priceTurn(store, { ...MUSE, ...RANGE }));
  const row = async () => (await store.listTurns('dave', { session_id: 's' }))[0];
  const first = await row();
  await store.recordTurn('dave', meta, await priceTurn(store, first));
  const again = await row();
  for (const f of ['input_tokens', 'cache_read_tokens', 'cache_read_low_tokens', 'cache_read_high_tokens', 'cost_nano', 'cost_cache_low_nano', 'savings_cache_low_nano']) assert.equal(again[f], first[f], f);
  const low = viewRow(again, 'low');
  assert.equal(low.cache_read_tokens, 600_000);
  assert.equal(low.input_tokens, 400_000);
  near(low.cost_usd, 0.59);
  assert.equal(viewRow(again, 'high'), again);
});
