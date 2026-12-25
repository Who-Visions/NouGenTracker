import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createD1 } from '../dev/d1shim.mjs';
import { makeApp } from '../src/worker.js';
import { createMcp } from '../src/mcp.js';
import { sha256b64u } from '../src/auth.js';
import { builtText, normalizeReceipt } from '../src/builtburned.js';
import { fixtureFetch } from './helpers.mjs';

const BASE = 'https://trckr.nougenai.com';
const KEY = 'trk_test_key_for_receipts';
const OPUS = { model: 'claude-opus-5-5', provider: 'anthropic' };

async function setup() {
  const app = makeApp({ DB: createD1(), PUBLIC_BASE_URL: BASE, TRCKR_SIGNING_SECRET: 's' }, { fetchImpl: fixtureFetch() });
  await app.scheduled();
  await app.store.createIngestKey('nougen', 'blade-claude-code', await sha256b64u(KEY));
  const post = async (path, body) => (await app.fetch(new Request(`${BASE}${path}`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), { waitUntil() {} })).json();
  const mcp = createMcp({ store: app.store, tenant: 'nougen' });
  return { app, post, mcp };
}

const turn = (rid, sid, extra = {}) => ({ ...OPUS, request_id: rid, session_id: sid, at: new Date().toISOString(), input_tokens: 100000, ...extra });

test('receipt ingest is idempotent on session + kind + ref and rejects bad rows one by one', async () => {
  const { app, post } = await setup();
  const sha = 'a'.repeat(40);
  const first = await post('/v1/receipts', { session_id: 's1', receipts: [{ kind: 'pr_merged', ref: sha, title: 'Who-Visions/NouGenTracker#84' }, { kind: 'deploy', ref: 'v-1' }, { kind: 'nope', ref: 'x' }, { kind: 'shard' }] });
  assert.equal(first.recorded, 2);
  assert.equal(first.rejected, 2);
  assert.match(first.receipts.find((x) => !x.ok && x.kind === 'nope').error, /kind must be one of/);
  const again = await post('/v1/receipts', [{ session_id: 's1', kind: 'pr_merged', ref: sha }, { session_id: 's1', kind: 'deploy', ref: 'v-1' }, { session_id: 's1', kind: 'commit', ref: 'b1' }]);
  assert.deepEqual([again.recorded, again.duplicates], [1, 2]);
  const rows = await app.store.listReceipts('nougen', 's1');
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.kind === 'pr_merged').source, 'blade-claude-code');
  const noKey = await app.fetch(new Request(`${BASE}/v1/receipts`, { method: 'POST', body: '[]' }), { waitUntil() {} });
  assert.equal(noKey.status, 401);
});

test('closing a budget leaves one budget_closed receipt, however many times it is closed', async () => {
  const { post, mcp } = await setup();
  await post('/v1/budget', { session_id: 'b1', cap_usd: 5, label: 'Trckr build' });
  await post('/v1/turns', [turn('r1', 'b1')]);
  await post('/v1/budget', { session_id: 'b1', close: true });
  await mcp.call('trckr_budget_set', { session_id: 'b1', close: true });
  const out = (await mcp.call('trckr_built_burned', { session_id: 'b1' })).structuredContent;
  assert.equal(out.built.counts.budget_closed, 1);
  assert.match(out.built.receipts[0].title, /^Trckr build closed at \$0\.4\d* of \$5/);
});

test('built vs burned splits billed, estimated and shadow, and reads as one line', async () => {
  const { post, mcp } = await setup();
  await post('/v1/turns', [turn('r1', 's1'), turn('r2', 's1'), turn('m1', 's1', { plan: 'meta-free' }), turn(null, 's1', { request_id: undefined, accounting: 'estimated', cost_low_usd: 0.1, cost_high_usd: 0.9 })]);
  await mcp.call('trckr_receipt', { session_id: 's1', receipts: [{ kind: 'pr_merged', ref: 'p1' }, { kind: 'pr_merged', ref: 'p2' }, { kind: 'deploy', ref: 'd1' }] });
  await mcp.call('trckr_receipt', { session_id: 's1', kind: 'shard', ref: 'shd_1' });
  const r = await mcp.call('trckr_built_burned', { session_id: 's1' });
  const b = r.structuredContent;
  // 100k uncached input at the fixture board's $4/M is $0.40 a turn.
  assert.deepEqual([b.burned.billed_usd, b.burned.estimated_usd, b.burned.shadow_usd, b.burned.usd], [0.8, 0.4, 0.4, 1.2]);
  assert.deepEqual([b.burned.estimated_low_usd, b.burned.estimated_high_usd, b.burned.turns], [0.1, 0.9, 4]);
  assert.deepEqual(b.built.counts, { pr_merged: 2, deploy: 1, shard: 1 });
  assert.equal(b.built.total, 4);
  assert.equal(b.text, '$1.20 burned ($0.80 billed, $0.40 est.), $0.40 shadow, 2 PRs merged, 1 deploy, 1 shard captured');
  assert.match(r.content[0].text, /^Session s1: \$1\.20 burned/);
  const s = await mcp.call('trckr_session', { session_id: 's1' });
  assert.equal(s.structuredContent.built_burned.built.total, 4);
  assert.match(s.content[0].text.split('\n')[1], /^Built vs burned: \$1\.20 burned/);
  assert.equal(builtText({}), 'nothing built yet');
  assert.throws(() => normalizeReceipt({ kind: 'deploy', ref: 'x' }), /session_id is required/);
});

test('with no session, the last 7 days of sessions are ranked by burn with their built counts', async () => {
  const { post, mcp } = await setup();
  await post('/v1/budget', { session_id: 'big', cap_usd: 50, label: 'Big build' });
  await post('/v1/turns', [turn('a1', 'big'), turn('a2', 'big'), turn('a3', 'big'), turn('c1', 'small'), turn('old', 'old', { at: new Date(Date.now() - 9 * 86400000).toISOString() })]);
  await post('/v1/receipts', { session_id: 'big', receipts: [{ kind: 'pr_merged', ref: 'x1' }, { kind: 'pr_merged', ref: 'x2' }] });
  const r = await mcp.call('trckr_built_burned', {});
  const top = r.structuredContent.sessions;
  assert.deepEqual(top.map((x) => x.session_id), ['big', 'small']);
  assert.equal(top[0].label, 'Big build');
  assert.equal(top[0].text, '$1.20 burned, 2 PRs merged');
  assert.equal(top[1].built.total, 0);
  assert.match(top[1].label, /blade-claude-code/);
  assert.match(r.content[0].text, /Big build: \$1\.20 burned, 2 PRs merged/);
});

test('built counts and total cover every receipt, past the 200 the list shows', async () => {
  const { mcp } = await setup();
  const receipts = Array.from({ length: 201 }, (_, i) => ({ kind: 'commit', ref: `c${i}` }));
  await mcp.call('trckr_receipt', { session_id: 'big', receipts });
  const b = (await mcp.call('trckr_built_burned', { session_id: 'big' })).structuredContent;
  assert.equal(b.built.counts.commit, 201);
  assert.equal(b.built.total, 201);
  assert.equal(b.built.receipts.length, 200);
  assert.match(b.text, /201 commits pushed/);
});
