import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceTurn } from '../src/engine.js';
import { refreshAll } from '../src/pricing/pool.js';
import { META_PINNED, parseMeta } from '../src/pricing/meta.js';
import { clock, freshStore } from './helpers.mjs';

// Text of Meta's own page, https://dev.meta.ai/models/muse-spark, as a browser read it Dec 4 2026,
// wrapped the way an HTML card renders it.
const PAGE = `<html><body><h1>Muse Spark</h1><p>Pricing for muse-spark models</p>
<div class="card"><h3>muse-spark-1.3</h3><p>Not used to improve our products.</p><dl><dt>Context window</dt><dd>1M</dd>
<dt>Input</dt><dd>$1.25</dd><dt>Cached input</dt><dd>$0.15</dd><dt>Output</dt><dd>$4.25</dd></dl></div>
<div class="card"><h3>muse-spark-1.3-contributor</h3><p>Used to improve our products.</p><dl><dt>Context window</dt><dd>1M</dd>
<dt>Input</dt><dd>$0.10</dd><dt>Cached input</dt><dd>$0.002</dd><dt>Output</dt><dd>$0.20</dd></dl></div></body></html>`;

test('meta parser reads each Muse Spark card: input, cached input, output; no cache write', () => {
  const { models, rejected } = parseMeta(PAGE);
  assert.deepEqual(rejected, []);
  const std = models.find((m) => m.model === 'muse-spark-1-3');
  const con = models.find((m) => m.model === 'muse-spark-1-3-contributor');
  assert.deepEqual([std.bands[0].input, std.bands[0].cache_read, std.bands[0].output], [1.25, 0.15, 4.25]);
  assert.deepEqual([con.bands[0].input, con.bands[0].cache_read, con.bands[0].output], [0.1, 0.002, 0.2]);
  assert.equal(std.bands[0].cache_write_5m, null);
  assert.equal(std.bands[0].cache_write_1h, null);
  // the bare id the Meta app logs maps to the standard model, never the contributor tier
  assert.ok(std.aliases.includes('muse-spark'));
  assert.equal(con.aliases.length, 0);
});

test('a page with no price cards yields no rows (so the pool falls back, never guesses)', () => {
  assert.equal(parseMeta('<html><div id="root"></div><script>render("muse-spark")</script></html>').models.length, 0);
  assert.equal(parseMeta(META_PINNED.text).models.length, 8);
});

async function loaded(fetchImpl = async () => new Response('', { status: 404 })) {
  const store = freshStore();
  await refreshAll(store, { only: 'meta', fetchImpl, now: clock('2026-12-04T22:30:00Z') });
  return store;
}

test('muse-spark turn is priced from the Meta card with provenance', async () => {
  const store = await loaded();
  const p = await priceTurn(store, { model: 'muse-spark', at: '2026-12-04T23:00:00Z', input_tokens: 100_000, cache_read_tokens: 900_000, output_tokens: 20_000 });
  assert.equal(p.status, 'priced');
  // 100k*$1.25 + 900k*$0.15 + 20k*$4.25 per 1M = 0.125 + 0.135 + 0.085
  assert.equal(p.cost_usd, 0.345);
  assert.equal(p.price.provider, 'meta');
  assert.equal(p.price.ref.source_url, 'https://dev.meta.ai/docs/pricing-rate-limits');
  assert.equal(p.price.ref.parser.endsWith('+pinned'), true);
});

test('plan meta-free: status shadow, actual $0, cost is the list-price shadow', async () => {
  const store = await loaded();
  const p = await priceTurn(store, { provider: 'meta-app', plan: 'meta-free', model: 'muse-spark', at: '2026-12-04T23:00:00Z', input_tokens: 1_000_000, output_tokens: 1_000_000 });
  assert.equal(p.status, 'shadow');
  assert.equal(p.actual_usd, 0);
  assert.equal(p.cost_usd, 5.5);
  assert.match(p.reason, /meta-free bills \$0/);
});

test('a 0-token turn is flagged no_tokens, never stored as a priced $0', async () => {
  const store = await loaded();
  const p = await priceTurn(store, { model: 'muse-spark', at: '2026-12-04T23:00:00Z', input_tokens: 0, output_tokens: 0 });
  assert.equal(p.status, 'no_tokens');
  assert.equal(p.cost_usd, null);
  assert.equal(p.cost_nano, null);
  await store.recordTurn('dave', { lane: 'meta-app', request_id: 'r1', session_id: 's1' }, p);
  const [row] = await store.usage('dave', { group_by: 'model' });
  assert.equal(row.no_tokens, 1);
  assert.equal(row.cost_usd, 0);
  const [t] = await store.listTurns('dave', { session_id: 's1' });
  assert.equal(t.status, 'no_tokens');
  assert.equal(t.cost_usd, null);
});

test('a live read of the Meta page wins, and a later failed fetch does not swap the pinned card back in', async () => {
  const store = freshStore();
  const now = clock('2026-12-05T10:00:00Z');
  const full = `<html><body>${META_PINNED.text.split('\n').map((l) => `<div class="card">${l}</div>`).join('')}</body></html>`;
  const live = await refreshAll(store, { only: 'meta', fetchImpl: async () => new Response(full, { status: 200 }), now });
  assert.equal(live[0].pinned, undefined);
  now.set('2026-12-05T11:00:00Z');
  const later = await refreshAll(store, { only: 'meta', fetchImpl: async () => new Response('', { status: 503 }), now });
  assert.equal(later[0].live_read_failed, true);
  const snap = await store.latestSnapshot('meta');
  assert.equal(snap.source_url, 'https://dev.meta.ai/docs/pricing-rate-limits');
  assert.equal(snap.parser.endsWith('+pinned'), false);
});

test('the hyphenated meta-muse-spark spelling prices like muse-spark', async () => {
  const store = await loaded();
  for (const model of ['meta-muse-spark', 'meta-muse-spark-1.3']) {
    const p = await priceTurn(store, { model, at: '2026-12-04T23:00:00Z', input_tokens: 1_000_000, output_tokens: 0 });
    assert.equal(p.status, 'priced', model);
    assert.equal(p.cost_usd, 1.25, model);
  }
});

test('the pricing page read: Wonder, Spark 1.1 to 1.3, both contributor ids, Ember tiers, free window, limits', async () => {
  const { models, rejected } = parseMeta(META_PINNED.text);
  assert.deepEqual(rejected, []);
  const by = Object.fromEntries(models.map((m) => [m.model, m]));
  const r = (id, i = 0) => [by[id].bands[i].input, by[id].bands[i].cache_read, by[id].bands[i].output];
  assert.deepEqual(r('muse-wonder-1-0'), [4, 0.2, 20]);
  for (const v of ['1-3', '1-2', '1-1']) assert.deepEqual(r(`muse-spark-${v}`), [1.25, 0.15, 4.25]);
  for (const v of ['1-3', '1-2']) assert.deepEqual(r(`muse-spark-${v}-contributor`), [0.1, 0.002, 0.2]);
  assert.deepEqual(r('muse-ember-1-0', 0), [0.1, 0.004, 0.5]);
  assert.deepEqual(r('muse-ember-1-0', 1), [0.3, 0.012, 1.5]);
  assert.equal(by['muse-ember-1-0'].bands[0].max_prompt_tokens, 200000);
  assert.equal(by['muse-ember-1-0'].bands[1].min_prompt_tokens, 200001);
  assert.deepEqual(r('muse-ember-1-1', 0), [0, 0, 0]);
  assert.deepEqual(r('muse-ember-1-1', 1), [0.07, 0.002, 0.35]);
  assert.ok(by['muse-spark-1-3'].aliases.includes('muse-spark'));
  assert.ok(by['muse-wonder-1-0'].aliases.includes('muse-wonder'));
  assert.ok(by['muse-ember-1-1'].aliases.includes('muse-ember'));
  assert.match(by['muse-spark-1-3-contributor'].notes, /150 RPM, 3,000,000 TPM/);

  const store = await loaded();
  const price = (t) => priceTurn(store, { output_tokens: 1_000_000, input_tokens: 1_000_000, ...t });
  assert.equal((await price({ model: 'muse-ember-1.1', at: '2026-12-10T12:00:00Z' })).cost_usd, 0);
  assert.equal((await price({ model: 'muse-ember-1.1', at: '2026-12-16T12:00:00Z' })).cost_usd, 0.42);
  assert.equal((await price({ model: 'muse-ember-1.0', at: '2026-12-10T12:00:00Z', input_tokens: 150_000 })).cost_usd, 0.515);
  assert.equal((await price({ model: 'muse-ember-1.0', at: '2026-12-10T12:00:00Z', input_tokens: 300_000 })).cost_usd, 1.59);
  assert.equal((await price({ model: 'muse-wonder', at: '2026-12-10T12:00:00Z' })).cost_usd, 24);
});
