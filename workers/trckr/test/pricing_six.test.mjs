// Regression tests for the six pricing-parser defects of Dec 8 2026: Meta live page shape, dated
// Gemini bands, per-unit (TTS / image) rows, OpenAI tier edges, OpenRouter zero-savings cache
// rows, and Hugging Face inverted rows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { parseGemini } from '../src/pricing/gemini.js';
import { parseHuggingFace } from '../src/pricing/huggingface.js';
import { parseMeta } from '../src/pricing/meta.js';
import { parseOpenAI } from '../src/pricing/openai.js';
import { parseOpenRouter } from '../src/pricing/openrouter.js';
import { PARSER_VERSION, sha256Hex } from '../src/pricing/core.js';
import { refreshAll } from '../src/pricing/pool.js';
import { clock, fixture, fixtureFetch, freshStore } from './helpers.mjs';

const rates = (m) => [m.bands[0].input, m.bands[0].cache_read, m.bands[0].output];

// 1. Meta: the live page is client-rendered; its cards arrive only as script data.
test('meta: client-rendered page (__NEXT_DATA__) yields both Muse Spark cards', () => {
  const { models, rejected } = parseMeta(fixture('meta_muse_spark_app.html'));
  assert.deepEqual(rejected, []);
  const std = models.find((m) => m.model === 'muse-spark-1-3');
  const con = models.find((m) => m.model === 'muse-spark-1-3-contributor');
  assert.deepEqual(rates(std), [1.25, 0.15, 4.25]);
  assert.deepEqual(rates(con), [0.1, 0.002, 0.2]);
  assert.ok(std.aliases.includes('muse-spark'));
  assert.equal(std.bands[0].cache_write_5m, null);
});

test('meta: escaped RSC chunk, labelled rows and per-token keys read the same card', () => {
  const rsc = '<html><div id="root"></div><script>self.__next_f.push([1,"{\\"id\\":\\"muse-spark-1.3\\",\\"input_price\\":\\"\\u00241.25\\",\\"cached_input_price\\":\\"\\u00240.15\\",\\"output_price\\":\\"\\u00244.25\\"}"])</script></html>';
  assert.deepEqual(rates(parseMeta(rsc).models[0]), [1.25, 0.15, 4.25]);
  const labelled = '<script>{"model":"muse-spark-1.3","rates":[{"label":"Input","value":"$1.25"},{"label":"Cached input","value":"$0.15"},{"label":"Output","value":"$4.25"}]}</script>';
  assert.deepEqual(rates(parseMeta(labelled).models[0]), [1.25, 0.15, 4.25]);
  const perToken = '<script>{"id":"muse-spark-1.3","input_cost_per_token":0.00000125,"cache_read_input_cost_per_token":0.00000015,"output_cost_per_token":0.00000425,"context_window":1000000}</script>';
  assert.deepEqual(rates(parseMeta(perToken).models[0]), [1.25, 0.15, 4.25]);
});

test('meta: a live read that prices only Muse Spark is partial and keeps the fuller browser read', async () => {
  const store = freshStore();
  const fetchImpl = async (url) => (url === 'https://dev.meta.ai/models/muse-spark' ? new Response(fixture('meta_muse_spark_app.html')) : new Response('', { status: 404 }));
  const [r] = await refreshAll(store, { only: 'meta', fetchImpl, now: clock('2026-12-08T01:00:00Z') });
  assert.equal(r.ok, true);
  assert.equal(r.pinned, true);
  const snap = await store.latestSnapshot('meta');
  assert.equal(snap.parser.endsWith('+pinned'), true);
  assert.equal(snap.source_url, 'https://dev.meta.ai/docs/pricing-rate-limits');
});

// 2. Gemini: the Jan 1 2027 doubling is two dated bands, picked by the turn's date.
test('gemini: 3.8 Flash and 3.6 Flash bill the old rate through Dec 31 and the new rate from Jan 1', async () => {
  const store = freshStore();
  await refreshAll(store, { only: 'google', fetchImpl: fixtureFetch(), now: clock('2026-12-08T01:00:00Z') });
  for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash']) {
    const turn = { model, input_tokens: 1_000_000, output_tokens: 1_000_000 };
    const before = await priceTurn(store, { ...turn, at: '2026-12-31T23:59:00Z' });
    const after = await priceTurn(store, { ...turn, at: '2027-01-01T00:00:00Z' });
    assert.equal(before.cost_usd, 4.5, model); // 0.75 + 3.75
    assert.equal(after.cost_usd, 9, model); // 1.50 + 7.50
  }
});

// 3. Gemini TTS / image: per-unit rates kept with their unit, never read as per-token.
test('gemini: TTS output is audio tokens; per-10s and per-image rates carry their unit', () => {
  const { models, rejected } = parseGemini(fixture('gemini_pricing.md'));
  assert.ok(!rejected.some((r) => /transposition/.test(r.reason)), JSON.stringify(rejected));
  const tts = models.find((m) => m.model === 'gemini-3-8-flash-tts');
  assert.deepEqual(tts.bands.map((b) => [b.input, b.output, b.valid_from, b.valid_until]), [
    [0.5, 9, null, '2027-01-01'],
    [1, 18, '2027-01-01', null],
  ]);
  assert.match(tts.notes, /output billed as audio tokens/);
  assert.deepEqual(tts.unit_prices[0], { field: 'output', unit: '10s audio', usd: 0.00225, valid_from: null, valid_until: '2027-01-01' });
  const img = models.find((m) => m.model === 'gemini-2-5-flash-image');
  assert.deepEqual(img.bands, []);
  assert.ok(img.unit_prices.some((u) => u.field === 'output' && u.unit === 'image' && u.usd === 0.039));
  // text models are untouched: no unit prices, text rates only
  const flash = models.find((m) => m.model === 'gemini-3-8-flash');
  assert.equal(flash.unit_prices, undefined);
  assert.equal(flash.notes, null);
});

test('gemini: a per-image model is listed but never billed per token', async () => {
  const store = freshStore();
  await refreshAll(store, { only: 'google', fetchImpl: fixtureFetch(), now: clock('2026-12-08T01:00:00Z') });
  const p = await priceTurn(store, { model: 'gemini-2.5-flash-image', at: '2026-12-08T02:00:00Z', input_tokens: 1000, output_tokens: 1290 });
  assert.notEqual(p.status, 'priced');
  assert.match(p.reason, /priced per image/);
});

// 4. OpenAI: "<272K" / ">272K" bands meet with no gap and no overlap.
test('openai: long-context bands are contiguous at the published limit', () => {
  const { models } = parseOpenAI(fixture('openai_standard_catalog.md'));
  for (const m of models) {
    const sized = m.bands.filter((b) => b.max_prompt_tokens !== null || b.min_prompt_tokens !== null);
    if (sized.length < 2) continue;
    const [short, long] = sized;
    assert.equal(long.min_prompt_tokens, short.max_prompt_tokens + 1, m.model);
  }
});

// 5. OpenRouter: cache read at the input rate is zero savings, not invalid.
test('openrouter: cache_read equal to input is accepted; dearer cache read is still refused', () => {
  const doc = {
    data: [
      { id: 'openai/gpt-oss-20b', name: 'gpt-oss-20b', pricing: { prompt: '0.00000003', completion: '0.00000014', input_cache_read: '0.00000003' } },
      { id: 'x/bad', name: 'bad', pricing: { prompt: '0.00000003', completion: '0.00000014', input_cache_read: '0.00000004' } },
    ],
  };
  const { models, rejected } = parseOpenRouter(JSON.stringify(doc));
  assert.deepEqual(models.map((m) => [m.model, m.bands[0].cache_read]), [['openai/gpt-oss-20b', 0.03]]);
  assert.deepEqual(rejected.map((r) => r.model), ['x/bad']);
});

// 6. Hugging Face: a published output rate below input is a real price, accepted and flagged.
test('huggingface: inverted rows are accepted with a flag; malformed rows still refused', () => {
  const doc = {
    data: [
      { id: 'google/gemma-4-31b-it', providers: [{ provider: 'modal', status: 'live', pricing: { input: 0.34, output: 0.1 } }] },
      { id: 'x/neg', providers: [{ provider: 'p', status: 'live', pricing: { input: 0.3, output: 0 } }] },
    ],
  };
  const { models, rejected } = parseHuggingFace(JSON.stringify(doc));
  assert.equal(models.length, 1);
  assert.deepEqual([models[0].bands[0].input, models[0].bands[0].output], [0.34, 0.1]);
  assert.match(models[0].flags[0], /inverted/);
  assert.deepEqual(rejected.map((r) => r.model), ['x/neg:p']);
});

// 7. A parser fix reaches pools whose provider page bytes did not change: the version bump makes
// the stored (body hash, parser) pair stale, so the same page is reparsed and the new rows saved.
test('parser version bump: an unchanged page parsed under the old version is reparsed on refresh', async () => {
  const store = freshStore();
  const body = fixture('gemini_pricing.md');
  const body_sha256 = await sha256Hex(body);
  const old = 'trckr-parse/1';
  const fresh = parseGemini(body);
  // What the old parser stored: the same page, minus the per-unit TTS row it could not read.
  await store.saveSnapshot({
    source: 'google', source_url: 'https://ai.google.dev/gemini-api/docs/pricing.md.txt', page_url: 'p',
    fetched_at: '2026-12-07T01:00:00.000Z', http_status: 200, body_sha256, parser: old,
    snapshot_id: (await sha256Hex(`google|${body_sha256}|${old}`)).slice(0, 24),
    models: fresh.models.filter((m) => m.model !== 'gemini-3-8-flash-tts'), rejected: [],
  });
  assert.ok(!(await store.latestSnapshot('google')).models.some((m) => m.model === 'gemini-3-8-flash-tts'));
  const [r] = await refreshAll(store, { only: 'google', fetchImpl: fixtureFetch(), now: clock('2026-12-08T01:00:00Z') });
  assert.equal(r.changed, true);
  const latest = await store.latestSnapshot('google');
  assert.equal(latest.parser, PARSER_VERSION);
  assert.notEqual(PARSER_VERSION, old);
  assert.ok(latest.models.some((m) => m.model === 'gemini-3-8-flash-tts'), 'the TTS row the fixed parser reads is now stored');
});
