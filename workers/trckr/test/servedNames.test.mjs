import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { clock, fixtureFetch, freshStore } from './helpers.mjs';

const M = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 1_000_000 };
const price = (store, model, at = '2026-05-25T12:00:00Z', o = {}) => priceTurn(store, { ...M, model, at, ...o });

test("Antigravity's internal names price as Gemini 3.5 Flash, only on the days checked", async () => {
  const store = freshStore();
  for (const model of ['gemini-3-flash-a', 'gemini-3-flash-b']) {
    const p = await price(store, model, undefined, { provider: 'google' });
    assert.equal(p.cost_usd, 10.65);
    assert.match(p.price.basis, /internal name for Gemini 3\.5 Flash; .*Google Cloud rate/);
    assert.equal((await price(store, model, '2026-07-13T23:00:00Z')).status, 'priced');
    for (const at of ['2026-05-19T12:00:00Z', '2026-07-14T12:00:00Z']) assert.equal((await price(store, model, at)).status, 'unpriced', at);
  }
});

test('a retired Codex model takes the rate on its own page', async () => {
  const p = await price(freshStore(), 'gpt-5.2-codex', '2026-01-08T12:00:00Z', { provider: 'openai' });
  assert.equal(p.cost_usd, 15.925);
  assert.match(p.price.ref.page_url, /gpt-5\.2-codex$/);
  assert.equal((await price(freshStore(), 'gpt-5.1-codex-mini', '2026-02-10T12:00:00Z')).cost_usd, 2.275);
  assert.equal((await price(freshStore(), 'gpt-5.2-codex', '2026-01-08T12:00:00Z', { provider: 'anthropic' })).status, 'unpriced');
});

test('thinking and effort names price as the model they run', async () => {
  const store = freshStore();
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T06:00:00Z') });
  for (const [logged, base] of [['claude-opus-4-6-thinking', 'claude-opus-4-6'], ['gemini-3.1-pro-low', 'gemini-3.1-pro-preview']]) {
    const [a, b] = [await price(store, logged), await price(store, base)];
    assert.equal(b.status, 'priced', base);
    assert.equal(a.cost_usd, b.cost_usd);
  }
  assert.equal((await price(store, 'claude-made-up-thinking')).status, 'unpriced');
});

test("Antigravity's serving names price as Gemini 3.8 Flash and Gemini 4 Argon", async () => {
  const store = freshStore();
  await refreshAll(store, { fetchImpl: fixtureFetch(), now: clock('2026-11-24T06:00:00Z') });
  const names = { 'gemini-3.8-flash': ['n', 's', 'p', 'control', 'tiered'], 'gemini-4-argon': ['trial', 'c'] };
  for (const [base, tails] of Object.entries(names)) {
    const want = await price(store, base, '2026-10-20T12:00:00Z', { provider: 'google' });
    assert.equal(want.status, 'priced', base);
    for (const tail of tails) {
      const got = await price(store, `${base}-${tail}`, '2026-10-20T12:00:00Z', { provider: 'google' });
      assert.equal(got.cost_usd, want.cost_usd, `${base}-${tail}`);
      assert.match(got.price.basis, /serving name/);
    }
  }
  for (const model of ['gemini-3.8-flash-zz', 'gemini-4-argon-zz']) assert.equal((await price(store, model)).status, 'unpriced', model);
});
