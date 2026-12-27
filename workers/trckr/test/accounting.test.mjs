import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createD1 } from '../dev/d1shim.mjs';
import { makeApp } from '../src/worker.js';
import { createMcp } from '../src/mcp.js';
import { sha256b64u } from '../src/auth.js';
import { fixtureFetch } from './helpers.mjs';

const BASE = 'https://trckr.nougenai.com';
const KEY = 'trk_test_key_for_accounting';
// The fixture board prices claude-opus-5-5 input at $4/M: 25k uncached input is $0.10.
const OPUS = { model: 'claude-opus-5-5', provider: 'anthropic', at: '2026-11-24T06:00:00Z' };
const r6 = (x) => Math.round(x * 1e6) / 1e6;

async function setup() {
  const env = { DB: createD1(), PUBLIC_BASE_URL: BASE, TRCKR_SIGNING_SECRET: 's' };
  const app = makeApp(env, { fetchImpl: fixtureFetch() });
  await app.scheduled();
  await app.store.createIngestKey('nougen', 'test-lane', await sha256b64u(KEY));
  const post = async (path, body) =>
    (await app.fetch(new Request(`${BASE}${path}`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), { waitUntil() {} })).json();
  const mcp = createMcp({ store: app.store, tenant: 'nougen', fetchImpl: fixtureFetch(), canRefresh: false });
  const tool = async (name, args) => (await mcp.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const session = async (sid) => (await app.store.usage('nougen', { group_by: 'session', session_id: sid }))[0];
  return { app, post, tool, session };
}

test('default classification: provider usage is verified, existing estimate markers are estimated, explicit wins', async () => {
  const { post } = await setup();
  const r = await post('/v1/turns', [
    { ...OPUS, request_id: 'msg_1', client: 'claude-code', input_tokens: 25000 },
    { ...OPUS, request_id: 'ext:abc', client: 'trckr-ext-est', input_tokens: 25000 },
    { ...OPUS, request_id: 'agy-1234-t1', lane: 'antigravity', input_tokens: 25000 },
    { ...OPUS, request_id: 'msg_2', estimated: true, input_tokens: 25000 },
    { ...OPUS, request_id: 'agy-1234-t2', lane: 'antigravity', accounting: 'verified', input_tokens: 25000 },
    { ...OPUS, input_tokens: 25000 },
    { ...OPUS, request_id: 'msg_3', accounting: 'guessed', input_tokens: 25000 },
  ]);
  assert.deepEqual(r.turns.map((t) => t.accounting || t.error), ['verified', 'estimated', 'verified', 'estimated', 'verified', 'estimated', 'accounting must be verified, estimated or reconciled']);
  assert.match(r.turns[5].request_id, /^ngr_[0-9a-f]{24}$/, 'an estimate with no request id gets one');
  assert.equal(r.recorded, 6);
});

test('Antigravity counts in full whatever the sender calls it; Muse and other estimates keep their label', async () => {
  const { post, session } = await setup();
  const t = { ...OPUS, session_id: 's-agy', input_tokens: 25000, accounting: 'estimated' };
  const r = await post('/v1/turns', [
    { ...t, request_id: 'agy-1-t1', lane: 'antigravity' },
    { ...t, request_id: 'x1', lane: 'phoebus-antigravity' },
    { ...t, request_id: 'x2', lane: 'cli', client: 'antigravity' },
    { ...t, request_id: 'dailies:whoart:2026-05-20:m:est', lane: 'whoart-dailies-backfill', client: 'dailies-backfill-est' },
  ]);
  assert.deepEqual(r.turns.map((x) => x.accounting), ['verified', 'verified', 'verified', 'verified']);
  const s = await session('s-agy');
  assert.deepEqual([s.turns, r6(s.billed_cost_usd), s.estimated_cost_usd], [4, 0.4, 0]);
  const other = await post('/v1/turns', [
    { ...t, request_id: 'd1', lane: 'htch-runtime-dailies-backfill', client: 'dailies-backfill-est', provider: 'meta', model: 'muse-spark-1.3', cache_read_low_tokens: 0, cache_read_high_tokens: 0 },
    { ...t, request_id: 'd2', lane: 'claude-duet' },
  ]);
  assert.deepEqual(other.turns.map((x) => x.accounting), ['estimated', 'estimated']);
});

test('a Claude model Antigravity files under google bills at Anthropic rates', async () => {
  const { post } = await setup();
  const r = await post('/v1/turns', [
    { ...OPUS, request_id: 'p1', input_tokens: 25000 },
    { ...OPUS, request_id: 'p3', model: `${OPUS.model}-medium`, provider: 'google', input_tokens: 25000 },
  ]);
  assert.ok(r.turns[0].cost_usd > 0);
  assert.deepEqual(r.turns.map((x) => x.cost_usd), Array(2).fill(r.turns[0].cost_usd));
});

test('an explicit estimate keeps its cost range and unknown fields, and returns a generated receipt id', async () => {
  const { tool, app } = await setup();
  const out = await tool('trckr_record_turn', { ...OPUS, lane: 'chatgpt-web', session_id: 's-est', accounting: 'estimated', input_tokens: 25000, cost_low_usd: 0.2, cost_high_usd: 0.05, unknown: ['reasoning', 'Cache', 'bad field!'] });
  const s = out.structuredContent;
  assert.equal(s.accounting, 'estimated');
  assert.match(s.receipt_id, /^ngr_[0-9a-f]{24}$/);
  assert.match(s.request_id, /^ngr_/);
  assert.equal(s.cost_low_usd, 0.05, 'a reversed range is put in order');
  assert.equal(s.cost_high_usd, 0.2);
  assert.deepEqual(s.unknown, ['reasoning', 'cache']);
  assert.equal(s.confidence, 'low');
  assert.match(out.content[0].text, /estimated, receipt ngr_.*no telemetry for reasoning, cache/);
  const [row] = await app.store.listTurns('nougen', { session_id: 's-est' });
  assert.deepEqual([row.accounting, row.receipt_id, row.cost_low_usd, row.cost_high_usd, row.unknown], ['estimated', s.receipt_id, 0.05, 0.2, ['reasoning', 'cache']]);
  const verifiedNoId = await tool('trckr_record_turn', { ...OPUS, lane: 'x', accounting: 'verified', input_tokens: 1 });
  assert.equal(verifiedNoId.isError, true);
  assert.match(verifiedNoId.content[0].text, /request_id is required unless accounting is estimated/);
});

test('reconciling replaces the estimate in place: verified numbers, one turn, no double count, resends ignored', async () => {
  const { tool, post, session } = await setup();
  const est = (await tool('trckr_record_turn', { ...OPUS, lane: 'chatgpt-web', request_id: 'web-1', session_id: 's-rec', accounting: 'estimated', input_tokens: 25000, cost_low_usd: 0.05, cost_high_usd: 0.3 })).structuredContent;
  let tot = await session('s-rec');
  assert.deepEqual([tot.turns, r6(tot.estimated_cost_usd), r6(tot.billed_cost_usd)], [1, 0.1, 0]);

  const ver = { ...OPUS, lane: 'openai-api', request_id: 'req_provider_9', session_id: 's-rec', input_tokens: 50000 };
  const rec = (await tool('trckr_record_turn', { ...ver, reconciles: est.receipt_id })).structuredContent;
  assert.deepEqual([rec.accounting, rec.receipt_id, rec.id], ['reconciled', est.receipt_id, est.id]);
  tot = await session('s-rec');
  assert.deepEqual([tot.turns, r6(tot.cost_usd), r6(tot.billed_cost_usd), tot.estimated_cost_usd, tot.reconciled_turns, tot.estimated_turns], [1, 0.2, 0.2, 0, 1, 0]);

  // The provider usage sent again (no reconciles), and a late resend of the estimate, both land on the same row.
  await post('/v1/turns', [ver]);
  await post('/v1/turns', [{ ...OPUS, lane: 'chatgpt-web', request_id: 'web-1', session_id: 's-rec', accounting: 'estimated', input_tokens: 25000 }]);
  tot = await session('s-rec');
  assert.deepEqual([tot.turns, r6(tot.cost_usd), tot.reconciled_turns], [1, 0.2, 1]);

  // Same lane + request id also reconciles, without a receipt.
  await post('/v1/turns', [{ ...OPUS, lane: 'web', request_id: 'web-9-t1', session_id: 's-rec2', input_tokens: 25000, accounting: 'estimated' }]);
  const r = await post('/v1/turns', [{ ...OPUS, lane: 'web', request_id: 'web-9-t1', session_id: 's-rec2', input_tokens: 75000, accounting: 'verified' }]);
  assert.equal(r.turns[0].accounting, 'reconciled');
  tot = await session('s-rec2');
  assert.deepEqual([tot.turns, r6(tot.billed_cost_usd), tot.estimated_cost_usd], [1, 0.3, 0]);

  const miss = await tool('trckr_record_turn', { ...ver, request_id: 'req_x', reconciles: 'ngr_nope' });
  assert.equal(miss.isError, true);
});

test('a provider request id reused on another lane never overwrites a reconciled row', async () => {
  const { tool, post, session } = await setup();
  const est = (await tool('trckr_record_turn', { ...OPUS, lane: 'chatgpt-web', request_id: 'web-7', session_id: 's-lane', accounting: 'estimated', input_tokens: 25000 })).structuredContent;
  await tool('trckr_record_turn', { ...OPUS, lane: 'openai-api', request_id: 'req_shared', session_id: 's-lane', input_tokens: 50000, reconciles: est.receipt_id });
  // Same provider request id, unrelated turn, different lane: its own row, the reconciled one untouched.
  const other = await post('/v1/turns', [{ ...OPUS, lane: 'other-lane', request_id: 'req_shared', session_id: 's-other', input_tokens: 75000 }]);
  assert.equal(other.turns[0].accounting, 'verified');
  const tot = await session('s-lane');
  assert.deepEqual([tot.turns, r6(tot.billed_cost_usd), tot.reconciled_turns], [1, 0.2, 1]);
  assert.equal(r6((await session('s-other')).billed_cost_usd), 0.3);
  // The provider resend on its own lane still lands on the reconciled row.
  const again = await post('/v1/turns', [{ ...OPUS, lane: 'openai-api', request_id: 'req_shared', session_id: 's-lane', input_tokens: 50000 }]);
  assert.equal(again.turns[0].accounting, 'reconciled');
  assert.deepEqual([(await session('s-lane')).turns, r6((await session('s-lane')).billed_cost_usd)], [1, 0.2]);
});

test('reconciling a provider turn that was already ingested folds it into the estimate row', async () => {
  const { tool, post, session } = await setup();
  const est = (await tool('trckr_record_turn', { ...OPUS, lane: 'chatgpt-web', request_id: 'web-8', session_id: 's-fold', accounting: 'estimated', input_tokens: 25000 })).structuredContent;
  const ver = { ...OPUS, lane: 'openai-api', request_id: 'req_early', session_id: 's-fold', input_tokens: 50000 };
  await post('/v1/turns', [ver]);
  let tot = await session('s-fold');
  assert.deepEqual([tot.turns, r6(tot.cost_usd)], [2, 0.3]); // $0.10 estimate + $0.20 provider turn, not yet linked
  const rec = (await tool('trckr_record_turn', { ...ver, reconciles: est.receipt_id })).structuredContent;
  assert.deepEqual([rec.accounting, rec.id], ['reconciled', est.id]);
  tot = await session('s-fold');
  assert.deepEqual([tot.turns, r6(tot.cost_usd), r6(tot.billed_cost_usd), tot.reconciled_turns, tot.verified_turns], [1, 0.2, 0.2, 1, 0]);
});

test('an estimate replayed after reconciliation reports the retained verified row, not the replay', async () => {
  const { tool, post } = await setup();
  const est = (await tool('trckr_record_turn', { ...OPUS, lane: 'chatgpt-web', request_id: 'web-9', session_id: 's-replay', accounting: 'estimated', input_tokens: 25000 })).structuredContent;
  await tool('trckr_record_turn', { ...OPUS, lane: 'openai-api', request_id: 'req_9', session_id: 's-replay', input_tokens: 50000, reconciles: est.receipt_id });
  const replay = { ...OPUS, lane: 'chatgpt-web', request_id: 'web-9', session_id: 's-replay', accounting: 'estimated', input_tokens: 25000 };
  const m = (await tool('trckr_record_turn', replay)).structuredContent;
  assert.deepEqual([m.accounting, m.retained, r6(m.cost_usd), m.tokens.input], ['reconciled', true, 0.2, 50000]);
  assert.equal(m.cost_low_usd, undefined);
  const w = (await post('/v1/turns', [replay])).turns[0];
  assert.deepEqual([w.accounting, w.retained, r6(w.cost_usd), w.tokens.input, w.receipt_id], ['reconciled', true, 0.2, 50000, est.receipt_id]);
});

test('usage and budgets split billed from estimated; the cap still counts all spend', async () => {
  const { tool, post } = await setup();
  await post('/v1/budget', { session_id: 's-split', cap_usd: 1 });
  await post('/v1/turns', [
    { ...OPUS, request_id: 'msg_a', session_id: 's-split', input_tokens: 100000 },
    { ...OPUS, request_id: 'chat-1', session_id: 's-split', accounting: 'estimated', input_tokens: 25000, cost_low_usd: 0.05, cost_high_usd: 0.2, unknown: ['reasoning'] },
  ]);
  const u = (await tool('trckr_usage', { group_by: 'session', session_id: 's-split', since: '2026-01-01T00:00:00Z' })).structuredContent;
  const row = u.rows[0];
  assert.deepEqual([r6(row.cost_usd), r6(row.billed_cost_usd), r6(row.estimated_cost_usd), r6(row.estimated_low_usd), r6(row.estimated_high_usd)], [0.5, 0.4, 0.1, 0.05, 0.2]);
  assert.deepEqual([row.verified_turns, row.estimated_turns, row.unknown_turns, row.unknown_fields], [1, 1, 1, { reasoning: 1 }]);
  assert.deepEqual([r6(u.totals.billed_cost_usd), r6(u.totals.estimated_cost_usd)], [0.4, 0.1]);
  assert.match((await tool('trckr_usage', { group_by: 'session', session_id: 's-split', since: '2026-01-01T00:00:00Z' })).content[0].text, /billed, .* estimated/);
  const b = (await tool('trckr_budget', { session_id: 's-split' })).structuredContent;
  assert.deepEqual([b.spent_usd, b.billed_usd, b.estimated_usd, b.estimated_low_usd, b.estimated_high_usd, b.pct], [0.5, 0.4, 0.1, 0.05, 0.2, 50]);
  const s = (await tool('trckr_session', { session_id: 's-split' })).structuredContent;
  assert.deepEqual([r6(s.totals.billed_cost_usd), r6(s.totals.estimated_cost_usd)], [0.4, 0.1]);
});

test('migration 0008 backfills accounting from the markers already in the data', () => {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).filter((n) => n.endsWith('.sql')).sort();
  const at = files.indexOf('0008_accounting.sql');
  assert.ok(at > 0);
  for (const f of files.slice(0, at)) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const ins = db.prepare(`INSERT INTO turns (id, owner, lane, request_id, client, model, at, status, cost_nano, received_at) VALUES (?, 'o', ?, ?, ?, 'm', '2026-11-24T06:00:00Z', 'priced', 100, 'now')`);
  ins.run('a0000000000000000000000000000001', 'phoebus-opus', 'msg_1', 'claude-code');
  ins.run('a0000000000000000000000000000002', 'chrome-ext', 'ext:k', 'trckr-ext-est');
  ins.run('a0000000000000000000000000000003', 'antigravity', 'agy-x-t1', null);
  ins.run('a0000000000000000000000000000004', 'whoart-dailies-backfill', 'dailies:whoart:2026-05-20:m:est', 'dailies-backfill-est');
  for (const f of files.slice(at)) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const rows = db.prepare('SELECT accounting, cost_low_nano, cost_high_nano, receipt_id FROM turns ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(rows.map((r) => r.accounting), ['verified', 'estimated', 'verified', 'verified'], '0012 counts Antigravity in full');
  assert.deepEqual(rows.map((r) => r.cost_low_nano), [null, 100, null, null]);
  assert.equal(rows[0].receipt_id, 'ngr_a00000000000000000000000');
});
