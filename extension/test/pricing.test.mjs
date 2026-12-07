import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import * as core from '../../workers/trckr/src/pricing/core.js';
import { priceTurn as workerPriceTurn } from '../../workers/trckr/src/engine.js';
import { workerPrices } from './live-prices.mjs';

const P = createRequire(import.meta.url)('../lib/pricing.js');

test('model ids and money math match the Trckr worker exactly', () => {
  const ids = ['claude-opus-5-5[1m]', 'Claude Opus 5.5', 'models/gemini-2.5-pro', 'anthropic/claude-sonnet-4-5-20250929', 'gpt-5.5-preview', ' GPT 5.5 (Thinking) '];
  for (const id of ids) {
    assert.equal(P.normalizeModel(id), core.normalizeModel(id), id);
    assert.deepEqual(P.modelCandidates(id), core.modelCandidates(id), id);
  }
  for (const [n, r] of [[1, 4], [999, 0.2], [123457, 3.75], [1_000_000, 20], [7, 0.000001], [500, 0.0005], [1500, 1.25]]) {
    assert.equal(P.costNano(n, r), core.costNano(n, r), `${n}@${r}`);
  }
});

test('the public price feed needs no key and allows any origin', async () => {
  const { status, cors, body } = await workerPrices();
  assert.equal(status, 200);
  assert.equal(cors, '*');
  assert.ok(P.flatten(body).length > 10, 'models discovered from the feed');
});

test('a turn costs the same in the extension as in the worker engine, to the nano-dollar', async () => {
  const { body, app } = await workerPrices();
  const turn = { at: '2026-12-01T15:00:00Z', input_tokens: 1234, output_tokens: 5678, cache_read_tokens: 90000, cache_write_5m_tokens: 4321, cache_write_1h_tokens: 0 };
  let checked = 0;
  for (const m of P.flatten(body).filter((x) => ['anthropic', 'openai', 'google'].includes(x.provider)).slice(0, 40)) {
    const band = P.pickBand(m, turn);
    if (!band || band.cache_read == null || band.cache_write_5m == null) continue; // write fallback differs by design
    const ext = P.priceTurn(m, turn);
    const w = await workerPriceTurn(app.store, { ...turn, model: m.model, provider: m.provider });
    if (w.status !== 'priced') continue;
    assert.equal(ext.cost_nano, w.cost_nano, m.model);
    checked++;
  }
  assert.ok(checked >= 3, `checked ${checked} models`);
});

test('page labels resolve to priced models at runtime, and vague labels stay unpriced', async () => {
  const { body } = await workerPrices();
  const all = P.flatten(body);
  const pick = (provider) => all.find((m) => m.provider === provider && /\d/.test(m.model) && m.display);
  for (const provider of ['anthropic', 'openai', 'google']) {
    const m = pick(provider);
    if (!m) continue;
    assert.equal(P.resolveModel(body, m.model, provider).model.model, m.model, `id ${m.model}`);
    assert.equal(P.resolveModel(body, m.display, provider).model.model, m.model, `display ${m.display}`);
  }
  assert.equal(P.resolveModel(body, 'Fast', 'google'), null);
  assert.equal(P.resolveModel(body, 'Thinking', 'openai'), null);
  assert.equal(P.resolveModel(body, '', 'anthropic'), null);
});

test('scored label match is deterministic and needs the version numbers to agree', () => {
  const prices = { providers: [{ provider: 'anthropic', models: [
    { model: 'claude-opus-5-5', display: 'Claude Opus 5.5', bands: [{ input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 }] },
    { model: 'claude-opus-5', display: 'Claude Opus 5', bands: [{ input: 5, output: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 }] },
    { model: 'claude-sonnet-5-5', display: 'Claude Sonnet 5.5', bands: [{ input: 3, output: 15, cache_read: 0.3, cache_write_5m: 3.75, cache_write_1h: 6 }] },
  ] }] };
  assert.equal(P.resolveModel(prices, 'Opus 5.5', 'anthropic').model.model, 'claude-opus-5-5');
  assert.equal(P.resolveModel(prices, 'Opus 5', 'anthropic').model.model, 'claude-opus-5');
  assert.equal(P.resolveModel(prices, 'Sonnet 5.5 Extended', 'anthropic').model.model, 'claude-sonnet-5-5');
  assert.equal(P.resolveModel(prices, 'Haiku 5.5', 'anthropic'), null, 'no Haiku on the list: unpriced, not the nearest guess');
  for (let i = 0; i < 5; i++) assert.equal(P.resolveModel(prices, 'opus 5.5', 'anthropic').model.model, 'claude-opus-5-5');
});

test('token estimate is fixed and repeatable', () => {
  assert.equal(P.estimateTokens(''), 0);
  assert.equal(P.estimateTokens('abcd'), 1);
  assert.equal(P.estimateTokens('abcde'), 2);
  assert.equal(P.estimateTokens('hello   world'), 3); // whitespace runs collapse: "hello world" = 11 chars
  assert.equal(P.estimateTokens('日本語'), 3);
  assert.equal(P.estimateTokens('a'.repeat(4000)), 1000);
});

test('turns follow the cache model: warm prefix is read, cold prefix is written again', () => {
  const t0 = '2026-12-07T04:00:00.000Z';
  const msgs = [
    { role: 'user', tokens: 100 }, { role: 'assistant', tokens: 50, at: t0 },
    { role: 'user', tokens: 20 }, { role: 'assistant', tokens: 30, at: '2026-12-07T04:02:00.000Z' },
    { role: 'user', tokens: 10 }, { role: 'assistant', tokens: 40, at: '2026-12-07T04:30:00.000Z' },
  ];
  const turns = P.buildTurns(msgs, { ttl_minutes: 5 });
  assert.deepEqual(turns.map((t) => [t.cache_read_tokens, t.cache_write_5m_tokens, t.output_tokens]), [
    [0, 100, 50], // first turn: everything is new
    [150, 20, 30], // 2 min later: prior 150 read from cache, new 20 written
    [0, 210, 40], // 28 min later: cache expired, whole 210 written again
  ]);
  const band = { input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 };
  const model = { model: 'x', bands: [band] };
  const s = P.summarize(model, turns);
  // turn 2 by hand: 150*0.2 + 20*5 + 30*20 = 30 + 100 + 600 = 730 micro$ = 730000 nano$
  assert.equal(s.turns[1].cost_nano, '730000');
  assert.equal(s.turns[1].cache_hit_rate, 150 / 170);
  const total = s.turns.reduce((a, t) => a + BigInt(t.cost_nano), 0n);
  assert.equal(s.session_cost_usd, Number(total) / 1e9);
  assert.equal(s.session_cache_rate, 150 / (100 + 170 + 210));
});

test('an unpublished cache-write rate bills as input; an unpublished output rate stays unpriced', () => {
  const t = { at: '2026-12-07T00:00:00Z', cache_write_5m_tokens: 1000, output_tokens: 10 };
  const openaiLike = { model: 'gpt-x', bands: [{ input: 1.25, output: 10, cache_read: 0.125, cache_write_5m: null, cache_write_1h: null }] };
  assert.equal(P.priceTurn(openaiLike, t).cost_nano, String(1000n * 1250000n / 1000n + 10n * 10000000n / 1000n));
  const broken = { model: 'y', bands: [{ input: 1, output: null, cache_read: null, cache_write_5m: null, cache_write_1h: null }] };
  assert.deepEqual(P.priceTurn(broken, t).unpriced_components, ['output']);
  assert.equal(P.priceTurn(null, t).status, 'unpriced');
});

test('prompt-size tiers and dated bands apply per turn', () => {
  const m = { model: 'g', bands: [
    { max_prompt_tokens: 200000, input: 1.25, output: 10, cache_read: 0.125, valid_from: null, valid_until: null },
    { min_prompt_tokens: 200001, input: 2.5, output: 15, cache_read: 0.25, valid_from: null, valid_until: null },
  ] };
  assert.equal(P.pickBand(m, { at: '2026-12-07', input_tokens: 200000 }).input, 1.25);
  assert.equal(P.pickBand(m, { at: '2026-12-07', input_tokens: 150000, cache_read_tokens: 60000 }).input, 2.5);
  const dated = { model: 'd', bands: [{ input: 1, output: 2, valid_until: '2026-12-01' }, { input: 3, output: 6, valid_from: '2026-12-01' }] };
  assert.equal(P.pickBand(dated, { at: '2026-11-30T23:00:00Z' }).input, 1);
  assert.equal(P.pickBand(dated, { at: '2026-12-01T00:00:00Z' }).input, 3);
});

test('a price carries when it was last checked, not only when it last changed', () => {
  const [seen, unseen] = P.flatten({ providers: [
    { provider: 'a', fetched_at: '2026-12-03T00:00:00Z', last_seen_at: '2026-12-07T00:00:00Z', models: [{ model: 'x' }] },
    { provider: 'b', fetched_at: '2026-12-04T00:00:00Z', models: [{ model: 'y' }] },
  ] });
  assert.equal(seen.checked_at, '2026-12-07T00:00:00Z');
  assert.equal(unseen.checked_at, '2026-12-04T00:00:00Z');
});
