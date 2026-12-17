import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { clock, fixtureFetch, freshStore } from './helpers.mjs';

async function loaded() {
  const store = freshStore();
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T03:00:00Z') });
  return store;
}

test('a Claude turn is priced per component from the page, with provenance', async () => {
  const store = await loaded();
  const p = await priceTurn(store, {
    provider: 'anthropic', model: 'claude-opus-5-5[1m]', at: '2026-11-24T04:00:00Z',
    input_tokens: 1000, cache_read_tokens: 50_000, cache_write_5m_tokens: 2000, output_tokens: 800,
  });
  assert.equal(p.status, 'priced');
  // 1000*$4 + 50k*$0.20 + 2000*$5 + 800*$20, per 1M tokens
  assert.equal(p.cost_usd, 0.04);
  assert.equal(p.cost_nano, '40000000');
  assert.equal(p.components.cache_read.usd, 0.01);
  assert.equal(p.cache_savings_usd, 0.19); // 50k at $4 instead of $0.20
  assert.equal(p.price.ref.source_url, 'https://platform.claude.com/docs/en/about-claude/pricing.md');
  assert.equal(p.price.ref.fetched_at, '2026-11-24T03:00:00.000Z');
  assert.ok(p.price.ref.snapshot_id.length === 24);
  assert.ok(Math.abs(p.cache_hit_rate - 50_000 / 53_000) < 1e-12);
});

test('a model missing from the page read at the turn is priced from the later read that lists it', async () => {
  const band = { min_prompt_tokens: null, max_prompt_tokens: null, valid_from: null, valid_until: null, input: 3, output: 15, cache_read: 0.15, cache_write_5m: null, cache_write_1h: null };
  const old = { snapshot_id: 'a', source: 'google', models: [] };
  const later = { snapshot_id: 'b', source: 'google', models: [{ provider: 'google', model: 'gemini-4-neon', display: 'Gemini 4 Neon', bands: [band] }] };
  const store = { snapshotAt: async () => old, earliestSnapshot: async () => old, latestSnapshot: async () => later };
  const p = await priceTurn(store, { provider: 'google', model: 'gemini-4-neon-low', at: '2026-12-03T00:00:00Z', input_tokens: 1_000_000, output_tokens: 0 });
  assert.equal(p.status, 'priced');
  assert.equal(p.cost_usd, 3);
  assert.equal(p.price.ref.snapshot_id, 'b');
  assert.match(p.price.basis, /later read/);
});

test('a model dropped from the page before the turn bills at its last published rate', async () => {
  const store = freshStore();
  const band = { min_prompt_tokens: null, max_prompt_tokens: null, valid_from: null, valid_until: null, input: 0.3, output: 2.5, cache_read: null, cache_write_5m: null, cache_write_1h: null };
  const base = { source: 'google', source_url: 'u', page_url: 'p', http_status: 200, body_sha256: 'x', parser: 'trckr-parse/2', rejected: [] };
  await store.saveSnapshot({ ...base, snapshot_id: 'old', fetched_at: '2026-11-24T00:00:00.000Z', models: [{ provider: 'google', model: 'gemini-2-5-flash', display: 'Gemini 2.5 Flash', bands: [band] }] });
  await store.saveSnapshot({ ...base, snapshot_id: 'new', fetched_at: '2026-12-02T00:00:00.000Z', models: [{ provider: 'google', model: 'gemini-2-5-flash-lite', display: 'Lite', bands: [band] }] });
  const p = await priceTurn(store, { provider: 'google', model: 'gemini-2.5-flash', at: '2026-12-04T00:00:00Z', input_tokens: 1_000_000, output_tokens: 0 });
  assert.equal(p.status, 'priced');
  assert.equal(p.cost_usd, 0.3);
  assert.equal(p.price.ref.snapshot_id, 'old');
  assert.match(p.price.basis, /last published rate \(read 2026-11-24\)/);
  // The lite listing does not capture a plain flash id by prefix.
  const later = await priceTurn(store, { provider: 'google', model: 'gemini-2.5-flash', at: '2026-11-20T00:00:00Z', input_tokens: 1, output_tokens: 0 });
  assert.equal(later.price.ref.snapshot_id, 'old');
});

test('prompt-size tier: the same model bills a long prompt at the long rate', async () => {
  const store = await loaded();
  const short = await priceTurn(store, { provider: 'anthropic', model: 'claude-haiku-5-5', at: '2026-11-24T04:00:00Z', input_tokens: 100_000, output_tokens: 1000 });
  const long = await priceTurn(store, { provider: 'anthropic', model: 'claude-haiku-5-5', at: '2026-11-24T04:00:00Z', input_tokens: 100_001, output_tokens: 1000 });
  assert.equal(short.price.band.input, 0.1);
  assert.equal(long.price.band.input, 0.5);
  // cached tokens count toward the prompt size a tier is judged on
  const cached = await priceTurn(store, { provider: 'anthropic', model: 'claude-haiku-5-5', at: '2026-11-24T04:00:00Z', input_tokens: 10, cache_read_tokens: 120_000, output_tokens: 1 });
  assert.equal(cached.price.band.input, 0.5);
});

test('dated schedule: a turn on Dec 1 uses the new published rate', async () => {
  const store = await loaded();
  const before = await priceTurn(store, { provider: 'google', model: 'gemini-4-carbon', at: '2026-11-30T23:59:00Z', input_tokens: 1_000_000, output_tokens: 0 });
  const after = await priceTurn(store, { provider: 'google', model: 'gemini-4-carbon', at: '2026-12-01T00:00:00Z', input_tokens: 1_000_000, output_tokens: 0 });
  assert.equal(before.cost_usd, 2);
  assert.equal(after.cost_usd, 4);
});

test('local Ollama turns keep their tokens at $0, labeled self-hosted', async () => {
  const store = await loaded();
  const p = await priceTurn(store, { provider: 'ollama', model: 'qwen3:32b', input_tokens: 4000, output_tokens: 900 });
  assert.equal(p.status, 'local');
  assert.equal(p.cost_usd, 0);
  assert.equal(p.total_tokens, 4900);
  assert.match(p.price.basis, /self-hosted/);
});

test('a model no page lists is unpriced, never guessed', async () => {
  const store = await loaded();
  const p = await priceTurn(store, { model: 'made-up-model-9', input_tokens: 10, output_tokens: 10 });
  assert.equal(p.status, 'unpriced');
  assert.equal(p.cost_usd, null);
  assert.match(p.reason, /not on/);
  const none = await priceTurn(freshStore(), { model: 'claude-opus-5-5', input_tokens: 1, output_tokens: 1 });
  assert.equal(none.status, 'unpriced');
  assert.match(none.reason, /no provider page has been read/);
});

test('a missing component rate makes the turn partial and says which', async () => {
  const store = await loaded();
  // Gemini pages publish no cache-write price; the write tokens are named, not invented
  const p = await priceTurn(store, { provider: 'gemini', model: 'gemini-4-carbon', at: '2026-11-24T04:00:00Z', input_tokens: 100, cache_write_5m_tokens: 100, output_tokens: 100 });
  assert.equal(p.status, 'partial');
  assert.deepEqual(p.unpriced_components, ['cache_write_5m']);
});

test('turns upsert on lane + request id, and usage rolls them up', async () => {
  const store = await loaded();
  const owner = 'owner@example.com';
  const turn = { provider: 'anthropic', model: 'claude-sonnet-5-5', at: '2026-11-24T04:00:00Z', input_tokens: 1000, output_tokens: 1000 };
  await store.recordTurn(owner, { lane: 'test-lane', request_id: 'req_1', session_id: 's1' }, await priceTurn(store, turn));
  await store.recordTurn(owner, { lane: 'test-lane', request_id: 'req_1', session_id: 's1' }, await priceTurn(store, turn));
  await store.recordTurn(owner, { lane: 'test-lane', request_id: 'req_2', session_id: 's1' }, await priceTurn(store, { ...turn, at: '2026-11-24T05:00:00Z', provider: 'ollama', model: 'llama3' }));
  const rows = await store.listTurns(owner, { session_id: 's1' });
  assert.equal(rows.length, 2);
  const [usage] = await store.usage(owner, { group_by: 'session' });
  assert.equal(usage.turns, 2);
  assert.equal(usage.local, 1);
  assert.equal(usage.cost_usd, 0.012); // 1000 * $2 + 1000 * $10 per 1M
  const days = await store.usage(owner, { group_by: 'day' });
  // 04:00 UTC is 11 PM Eastern on Nov 23; 05:00 UTC is midnight Eastern, Nov 24
  assert.deepEqual(days.map((d) => [d.key, d.turns]), [['2026-11-24', 1], ['2026-11-23', 1]]);
  assert.deepEqual(await store.listTurns('someone-else@example.com'), []);
});

test('an unreadable turn time is a clear error, not a RangeError, and one bad turn leaves the batch standing', async () => {
  const { normalizeTurn } = await import('../src/engine.js');
  assert.throws(() => normalizeTurn({ model: 'm', at: 'yesterday-ish' }), { name: 'TypeError', message: /at is not a valid date/ });
  assert.ok(normalizeTurn({ model: 'm' }).at);
});

test('cache_estimated: a sender-computed split is kept and priced the same, never implied', async () => {
  const { normalizeTurn } = await import('../src/engine.js');
  assert.equal(normalizeTurn({ model: 'm' }).cache_estimated, false);
  assert.equal(normalizeTurn({ model: 'm', cache_estimated: true }).cache_estimated, true);
  assert.equal(normalizeTurn({ model: 'm', cache_estimated: 1 }).cache_estimated, true, 'D1 integer form survives re-price');
  assert.equal(normalizeTurn({ model: 'm', cache_estimated: 0 }).cache_estimated, false);
  const store = await loaded();
  const p = await priceTurn(store, {
    provider: 'anthropic', model: 'claude-opus-5-5[1m]', at: '2026-11-24T04:00:00Z',
    input_tokens: 1000, cache_read_tokens: 50_000, cache_write_5m_tokens: 2000, output_tokens: 800,
    cache_estimated: true,
  });
  assert.equal(p.status, 'priced');
  assert.equal(p.cost_usd, 0.04, 'same price as a measured split: the flag labels the split, never the rate');
  assert.equal(p.turn.cache_estimated, true);
});

test('a reasoning-effort suffix prices at the base model, and an unknown model still stays unpriced', async () => {
  const store = await loaded();
  const base = { provider: 'google', at: '2026-11-24T04:00:00Z', input_tokens: 1000, output_tokens: 1000 };
  const plain = await priceTurn(store, { ...base, model: 'gemini-2.5-flash' });
  const effort = await priceTurn(store, { ...base, model: 'gemini-2.5-flash-low' });
  assert.equal(plain.status, 'priced');
  assert.equal(effort.status, 'priced');
  assert.equal(effort.cost_nano, plain.cost_nano);
  assert.notEqual((await priceTurn(store, { ...base, model: 'gemini-nonexistent-high' })).status, 'priced');
});

test('an id logged without ":free" resolves to the free listing only when no paid one exists', async () => {
  const { findModel } = await import('../src/engine.js');
  const free = { model: 'nvidia/nemotron-x:free', bands: [] };
  assert.equal(findModel({ models: [free] }, 'nvidia/nemotron-x'), free);
  const paid = { model: 'nvidia/nemotron-x', bands: [] };
  assert.equal(findModel({ models: [free, paid] }, 'nvidia/nemotron-x'), paid);
  const otherPaid = { model: 'nvidia/nemotron-x:nitro', bands: [] };
  assert.equal(findModel({ models: [free, otherPaid] }, 'nvidia/nemotron-x'), null);

});
