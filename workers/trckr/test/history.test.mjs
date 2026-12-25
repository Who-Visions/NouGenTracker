// Fleet history from the committed dailies: parity with fleet_summary.py, window math, paging
// under the per-call budget, and tenant gating (outside accounts never see the fleet's dailies).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import {
  listDailies, addRecords, emptySums, finalize, fleetHistory, windowRange, easternDay, easternMidnightIso, priceFor, slim, daysBetween,
} from '../src/history.js';
import { createMcp } from '../src/mcp.js';
import { makeApp } from '../src/worker.js';
import { sha256b64u } from '../src/auth.js';
import { createD1 } from '../dev/d1shim.mjs';
import { fixture } from './helpers.mjs';

const DAILIES = new URL('../../../dailies/', import.meta.url);

// The same files fleet_summary._read_dailies globs: dailies/<machine>/<digit>*.json, no archives.
function localFiles() {
  const out = [];
  for (const machine of readdirSync(DAILIES, { withFileTypes: true })) {
    if (!machine.isDirectory()) continue;
    for (const f of readdirSync(new URL(`${machine.name}/`, DAILIES))) {
      const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
      if (m) out.push({ machine: machine.name, date: m[1], path: `dailies/${machine.name}/${f}`, sha: `${machine.name}-${m[1]}` });
    }
  }
  return out;
}
const read = (path) => JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'));

function memCache() {
  const m = new Map();
  return {
    size: () => m.size,
    async match(req) { return m.has(req.url) ? new Response(m.get(req.url)) : undefined; },
    async put(req, res) { m.set(req.url, await res.text()); },
  };
}

// Serves the git tree listing and raw files from this checkout, counting every request.
function repoFetch(files = localFiles()) {
  const calls = { tree: 0, raw: 0 };
  const f = async (url) => {
    if (url.includes('/git/trees/')) {
      calls.tree += 1;
      return Response.json({ sha: 'tree1', truncated: false, tree: [...files.map((x) => ({ path: x.path, type: 'blob', sha: x.sha })), { path: 'dailies/blade1tb/archive-x/2026-07-02.json', type: 'blob', sha: 'arch' }] });
    }
    const m = /raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(dailies\/.+)$/.exec(url);
    if (m) {
      calls.raw += 1;
      return Response.json(read(m[1]));
    }
    return new Response('', { status: 404 });
  };
  f.calls = calls;
  return f;
}

const parity = JSON.parse(fixture('history_parity.json'));

for (const want of parity) {
  test(`port parity with fleet_summary.py: ${want.since} to ${want.until}`, () => {
    const recs = localFiles().filter((f) => f.date >= want.since && f.date <= want.until).map((f) => slim(read(f.path)));
    const sums = addRecords(emptySums(want.since, want.until), recs);
    const h = finalize(sums);
    assert.equal(h.list_cost_usd, want.list_cost_usd);
    assert.equal(h.no_cache_cost_usd, want.no_cache_cost_usd);
    assert.ok(Math.abs(sums.list_cost - want.list_cost_raw) < 1e-6, `raw list ${sums.list_cost} vs ${want.list_cost_raw}`);
    assert.ok(Math.abs(sums.no_cache_cost - want.no_cache_cost_raw) < 1e-6, `raw cold ${sums.no_cache_cost} vs ${want.no_cache_cost_raw}`);
    assert.equal(h.exact_tokens, want.exact_tokens);
    assert.equal(h.estimated_tokens, want.estimated_tokens);
    assert.equal(h.tokens, want.blended_total);
    assert.equal(h.invocations, want.invocations);
    assert.ok(Math.abs(h.confidence - want.confidence) < 1e-12);
    assert.equal(h.days_covered, want.days_covered);
    assert.deepEqual(h.machines.map((m) => m.machine).sort(), want.lanes);
    assert.ok(h.savings_usd >= 0 && h.cache_rate > 0 && h.cache_rate < 1);
    // Every number: the four dollar parts add up to the list cost, the token parts to the total.
    const parts = Object.values(sums.parts_usd).reduce((x, y) => x + y, 0);
    assert.ok(Math.abs(parts - sums.list_cost) < 1e-6, `parts ${parts} vs list ${sums.list_cost}`);
    const b = h.breakdown;
    assert.equal(b.total_tokens, h.tokens);
    assert.equal(b.input.tokens + b.cache_read.tokens + b.cache_write.tokens + b.output.tokens + b.reasoning_tokens, h.tokens);
    assert.equal(b.cost_with_cache_usd, h.list_cost_usd);
    assert.equal(b.cost_no_cache_usd, h.no_cache_cost_usd);
    assert.equal(b.saved_usd, h.savings_usd);
    assert.ok(Math.abs(b.input.usd + b.cache_read.usd + b.cache_write.usd + b.output.usd - h.list_cost_usd) <= 0.03);
  });
}

test('pricing falls back by the Python rules for a model the export never saw', () => {
  assert.deepEqual(priceFor('totally-new-model', '2026-12-08').slice(0, 3), [1, 4, 0.1]);
  assert.equal(priceFor('totally-new-model', '2026-12-08')[3], 'default-unpriced');
  assert.deepEqual(priceFor('<synthetic>', '2026-12-08').slice(0, 3), [0, 0, 0]);
  assert.deepEqual(priceFor('gemma2:2b', '2026-12-08').slice(0, 3), [0, 0, 0]);
  assert.deepEqual(priceFor('some-router:free', '2026-12-08').slice(0, 3), [0, 0, 0]);
  // A dated model before its first band uses the first band, after its last band the last one.
  const bands = priceFor('claude-opus-5-5', '2000-01-01');
  assert.equal(bands.length, 4);
});

test('window math: named windows end today Eastern and reach back N days, like fleet_summary(days=N)', () => {
  assert.deepEqual(windowRange('24h', '2026-12-08'), { since: '2026-12-07', until: '2026-12-08' });
  assert.deepEqual(windowRange('7d', '2026-12-08'), { since: '2026-12-01', until: '2026-12-08' });
  assert.deepEqual(windowRange('30d', '2026-12-08'), { since: '2026-11-08', until: '2026-12-08' });
  assert.deepEqual(windowRange('1y', '2026-12-08'), { since: '2025-12-08', until: '2026-12-08' });
  assert.throws(() => windowRange('2w', '2026-12-08'));
  assert.equal(easternDay(new Date('2026-12-09T03:00:00Z')), '2026-12-08');
  assert.equal(easternMidnightIso('2026-12-08'), '2026-12-08T05:00:00.000Z');
  assert.equal(easternMidnightIso('2026-07-04'), '2026-07-04T04:00:00.000Z');
  assert.equal(daysBetween('2026-02-27', '2026-03-02').length, 4);
  const h = finalize(emptySums('2026-12-01', '2026-12-03'));
  assert.equal(h.days_missing, 3);
  assert.match(h.warnings[0], /no telemetry/);
});

test('paging: a cold 1y window pages under the fetch budget, then answers from cache in one call', async () => {
  const fetchImpl = repoFetch();
  const cache = memCache();
  const now = new Date('2026-12-08T20:00:00Z');
  let h;
  let calls = 0;
  do {
    const before = fetchImpl.calls.raw;
    h = await fleetHistory({ fetchImpl, cache, window: '1y', now, maxFetches: 40 });
    assert.ok(fetchImpl.calls.raw - before <= 40, 'no call reads more than its budget');
    if (h.next_since) assert.ok(h.days_unread > 0);
    calls += 1;
  } while (h.next_since && calls < 50);
  assert.equal(h.complete, true);
  const files = localFiles().filter((f) => f.date >= '2025-12-08' && f.date <= '2026-12-08');
  assert.equal(fetchImpl.calls.raw, files.length, 'each file read once, archive folders never');
  const direct = finalize(addRecords(emptySums('2025-12-08', '2026-12-08'), files.map((f) => slim(read(f.path)))));
  assert.equal(h.list_cost_usd, direct.list_cost_usd);
  assert.equal(h.tokens, direct.tokens);
  assert.equal(h.days_missing, direct.days_missing);
  const again = await fleetHistory({ fetchImpl, cache, window: '1y', now });
  assert.equal(fetchImpl.calls.raw, files.length, 'second read is all cache');
  assert.equal(again.list_cost_usd, h.list_cost_usd);
  assert.equal(fetchImpl.calls.tree, 1, 'listing cached too');
});

test('tenant gating: the fleet reads dailies, an outside account only its own turns', async () => {
  const fetchImpl = repoFetch();
  const history = (a) => fleetHistory({ fetchImpl, window: a.window, now: new Date('2026-12-08T20:00:00Z') });
  const D = createD1();
  const { createStore } = await import('../src/store.js');
  const store = createStore(D);
  const fleetMcp = createMcp({ store, tenant: 'nougen', fleet: true, history });
  const outMcp = createMcp({ store, tenant: 'u_outsider', fleet: false, history });
  const list = await outMcp.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.result.tools.some((t) => t.name === 'trckr_history'));
  const call = (mcp, args) => mcp.rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trckr_history', arguments: args } });
  const fleet = (await call(fleetMcp, { window: '24h' })).result.structuredContent;
  assert.equal(fleet.source, 'dailies');
  assert.ok(fleet.list_cost_usd > 0 && fleet.machines_covered >= 1);
  const rawAfterFleet = fetchImpl.calls.raw;
  const out = (await call(outMcp, { window: '24h' })).result.structuredContent;
  assert.equal(out.source, 'trckr_turns');
  assert.equal(out.list_cost_usd, 0);
  assert.equal(fetchImpl.calls.raw, rawAfterFleet, 'an outside account never reads the dailies');
  // A turn on a model with no published price is flagged, not shown as a measured $0.
  // The turn is stamped one hour before the real clock: the outsider's `24h` window is read
  // against Date.now(), so a fixed Dec 8 date made this test pass only for a day.
  await outMcp.rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trckr_record_turn', arguments: { model: 'no-such-model-x', provider: 'local-unknown', lane: 'l', request_id: 'u1', session_id: 's', at: new Date(Date.now() - 3600e3).toISOString(), input_tokens: 100, output_tokens: 10 } } });
  const out2 = (await call(outMcp, { window: '24h' })).result.structuredContent;
  assert.equal(out2.unpriced_turns, 1);
  assert.ok(out2.warnings.some((w) => /no published price/.test(w)));

  // GET /v1/history with an ingest key: same gate by the key's owner.
  const env = { DB: D, PUBLIC_BASE_URL: 'https://trckr.nougenai.com', TRCKR_SIGNING_SECRET: 's', TRCKR_TENANT: 'nougen', TRCKR_ALLOWED_EMAILS: 'owner@example.com' };
  const app = makeApp(env, { store, historyFetch: fetchImpl, historyCache: null, fetchImpl: async () => new Response('', { status: 404 }), now: () => Date.parse('2026-12-08T20:00:00Z') });
  await store.createIngestKey('nougen', 'fleet', await sha256b64u('trk_fleetkey'));
  await store.createIngestKey('u_outsider', 'out', await sha256b64u('trk_outkey'));
  const get = (key, q = 'window=24h') => app.fetch(new Request(`https://trckr.nougenai.com/v1/history?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {} }), { waitUntil() {} });
  assert.equal((await get(null)).status, 401);
  const f = await (await get('trk_fleetkey')).json();
  assert.equal(f.source, 'dailies');
  assert.equal(f.list_cost_usd, fleet.list_cost_usd);
  const o = await (await get('trk_outkey')).json();
  assert.equal(o.source, 'trckr_turns');
  assert.equal((await get('trk_fleetkey', 'window=2w')).status, 400);
});

test('the bundled price table covers every model in the committed dailies', async () => {
  const { HISTORY_PRICES } = await import('../src/history_prices.js');
  const models = new Set();
  for (const f of localFiles()) for (const m of Object.keys(read(f.path).models || {})) models.add(m);
  const missing = [...models].filter((m) => !HISTORY_PRICES.dated[m]);
  assert.deepEqual(missing, [], 'run python history_prices.py after new models land');
  assert.ok(existsSync(new URL('../../../history_prices.py', import.meta.url)));
});

test('a refused listing serves the last good copy, and a token is sent when set', async () => {
  const store = new Map();
  const cache = {
    match: async (r) => (r.url.includes('/dailies-tree/') ? undefined : store.get(r.url)?.clone()),
    put: async (r, res) => { store.set(r.url, res.clone()); },
  };
  const seen = [];
  let status = 200;
  const fetchImpl = async (_url, init) => {
    seen.push(init.headers.authorization);
    return new Response(JSON.stringify({ sha: 'a', tree: [{ type: 'blob', path: 'dailies/m/2026-12-01.json', sha: 'b' }] }), { status });
  };
  await assert.rejects(listDailies({ fetchImpl: async () => new Response('', { status: 403 }), cache }), /403/);
  await listDailies({ fetchImpl, cache, token: 't' });
  status = 403;
  const after = await listDailies({ fetchImpl, cache });
  assert.equal(after.stale, true);
  assert.equal(after.files.length, 1);
  assert.deepEqual(seen, ['Bearer t', undefined]);
  const h = await fleetHistory({ fetchImpl: async (url) => (url.includes('/git/trees/') ? new Response('', { status: 403 }) : new Response('{}')), cache, window: '7d', now: new Date('2026-12-02T20:00:00Z') });
  assert.equal(h.listing_stale, true);
  assert.equal(h.complete, false);
  assert.match(h.warnings.join(' '), /last good file list/);
});
