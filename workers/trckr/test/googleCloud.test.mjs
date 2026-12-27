import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { clock, fixtureFetch, freshStore } from './helpers.mjs';

const TURN = { provider: 'google', input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 1_000_000 };

test('a Gemini model no live page lists takes the Google Cloud rate for its date', async () => {
  const store = freshStore();
  const cost = async (model, at, extra) => (await priceTurn(store, { ...TURN, model, at, ...extra })).cost_usd;
  assert.equal(await cost('gemini-3.7-flash', '2026-09-01T12:00:00Z'), 4.575);
  assert.equal(await cost('gemini-3.7-flash', '2027-01-02T12:00:00Z'), 9.15);
  assert.equal(await cost('gemini-3.7-flash-tiered', '2026-08-20T12:00:00Z'), null, 'a bare -tiered id is not guessed');
  assert.equal(await cost('gemini-3.5-flash-high', '2026-06-10T12:00:00Z'), 10.65);
  assert.equal(await cost('gemini-2.5-pro', '2026-06-10T12:00:00Z', { input_tokens: 100_000, cache_read_tokens: 0 }), 10.125);
  assert.equal(await cost('gemini-2.5-pro', '2026-06-10T12:00:00Z', { input_tokens: 200_001, cache_read_tokens: 0, output_tokens: 0 }), 0.5000025);
  const p = await priceTurn(store, { ...TURN, model: 'gemini-3.7-flash', at: '2026-09-01T12:00:00Z' });
  assert.equal(p.price.ref.source_url, 'https://cloud.google.com/model-garden/pricing');
  assert.match(p.price.basis, /Google Cloud rate \(read 2026-12-27\)/);
});

test('experiment ids and other providers never take the Google Cloud rate', async () => {
  const store = freshStore();
  for (const t of [{ model: 'gemini-3.8-flash-n' }, { model: 'gemini-3-flash-a' }, { model: 'gemini-3-flash-c', at: '2026-06-01T12:00:00Z' }, { provider: 'anthropic', model: 'gemini-3.7-flash' }]) {
    assert.equal((await priceTurn(store, { ...TURN, at: '2026-09-01T12:00:00Z', ...t })).status, 'unpriced', JSON.stringify(t));
  }
});

test('a live read of the model wins over the Google Cloud card', async () => {
  const store = freshStore();
  await refreshAll(store, { only: 'google', fetchImpl: fixtureFetch(), now: clock('2026-11-24T06:00:00Z') });
  const p = await priceTurn(store, { ...TURN, model: 'gemini-2.5-pro', at: '2026-11-24T12:00:00Z', input_tokens: 1000, cache_read_tokens: 0 });
  assert.doesNotMatch(p.price.basis, /Google Cloud rate/);
});
