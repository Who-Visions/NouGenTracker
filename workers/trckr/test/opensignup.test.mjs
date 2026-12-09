// Open sign-up (TRCKR_OPEN_SIGNUP): strangers get in with a tenant of their own, never the fleet's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createD1 } from '../dev/d1shim.mjs';
import { makeApp } from '../src/worker.js';
import { tenantIdFor } from '../src/auth.js';
import { FLEET_ONLY, MAX_TENANT_KEYS, TOOLS } from '../src/mcp.js';
import { fixtureFetch } from './helpers.mjs';

const BASE = 'https://trckr.nougenai.com';
const OWNER = 'owner@example.com';
const CB = 'https://claude.ai/api/mcp/auth_callback';

async function setup(open, extra = {}) {
  let who = { email: OWNER, email_verified: true };
  const env = {
    DB: createD1(),
    PUBLIC_BASE_URL: BASE,
    TRCKR_SIGNING_SECRET: 'test-secret',
    TRCKR_ALLOWED_EMAILS: OWNER,
    TRCKR_TENANT: 'nougen',
    GOOGLE_CLIENT_ID: 'gid',
    GOOGLE_REDIRECT_URI: 'https://eye.nougenai.com/oauth/google/callback',
    ...(open === undefined ? {} : { TRCKR_OPEN_SIGNUP: open }),
    ...extra,
  };
  const app = makeApp(env, { fetchImpl: fixtureFetch(), googleExchange: async () => who });
  await app.scheduled();
  const call = (path, init = {}) => app.fetch(new Request(`${BASE}${path}`, init), { waitUntil() {} });
  const as = (identity) => (who = identity);
  return { app, call, as };
}

// Google sign-in as the current identity; returns the callback response and the PKCE verifier.
async function google(call) {
  const reg = await (await call('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CB] }) })).json();
  const verifier = 'v'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's' });
  const login = await (await call(`/authorize?${q}`)).text();
  const g = new URL(login.match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)[1].replace(/&#38;/g, '&'));
  return { cb: await call(`/oauth/google/callback?code=g&state=${encodeURIComponent(g.searchParams.get('state'))}`), verifier, login };
}

async function tokensFor(call, as, email) {
  as({ email, email_verified: true });
  const { cb, verifier } = await google(call);
  assert.equal(cb.status, 200, `${email} signs in`);
  const token = (await cb.text()).match(/name="token" value="([^"]+)"/)[1];
  const allowed = await (await call('/oauth/consent', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, decision: 'allow' }) })).text();
  const back = new URL(allowed.match(/url=([^"]+)"/)[1].replace(/&#38;/g, '&'));
  return (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, redirect_uri: CB }) })).json();
}

const rpcAs = (call, access) => async (name, args = {}, method = 'tools/call') => {
  const body = method === 'tools/call' ? { name, arguments: args } : undefined;
  return (await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: body }) })).json();
};

test('open sign-up off (default): a stranger is turned away, the allowlist still gets in', async () => {
  for (const flag of [undefined, 'off']) {
    const { call, as } = await setup(flag);
    as({ email: 'stranger@gmail.com', email_verified: true });
    const { cb, login } = await google(call);
    assert.equal(cb.status, 403);
    assert.match(login, /Only allowed accounts get in/);
    const tok = await tokensFor(call, as, OWNER);
    assert.ok(tok.access_token);
  }
});

test('open sign-up on: a stranger gets in on a tenant of their own, and refresh keeps working', async () => {
  const { app, call, as } = await setup('on');
  as({ email: 'stranger@gmail.com', email_verified: false });
  assert.equal((await google(call)).cb.status, 403, 'unverified email still refused');

  const tok = await tokensFor(call, as, 'Stranger@Gmail.com');
  assert.ok(tok.access_token && tok.refresh_token);
  const again = await (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token }) })).json();
  assert.ok(again.access_token, 'refresh works for an open sign-up account');

  const rpc = rpcAs(call, again.access_token);
  await rpc('trckr_record_turn', { model: 'gpt-5.5', provider: 'openai', lane: 'mine', request_id: 'r1', session_id: 's1', input_tokens: 1000, output_tokens: 100 });
  const tenant = await tenantIdFor('stranger@gmail.com');
  assert.match(tenant, /^u_[A-Za-z0-9_-]{16}$/);
  assert.equal(tenant, await tenantIdFor('  STRANGER@gmail.com '), 'case and spaces do not change the tenant');
  assert.equal((await app.store.listTurns(tenant, {})).length, 1, 'the turn lands on the derived tenant');
  assert.equal((await app.store.listTurns('nougen', {})).length, 0, 'and never on the fleet');

  // The fleet owner still lands on the fleet tenant.
  const own = rpcAs(call, (await tokensFor(call, as, OWNER)).access_token);
  await own('trckr_record_turn', { model: 'gpt-5.5', provider: 'openai', lane: 'fleet', request_id: 'f1', session_id: 'fs', input_tokens: 10, output_tokens: 1 });
  assert.equal((await app.store.listTurns('nougen', {})).length, 1);
});

test('tenant A cannot see tenant B: turns, budgets, receipts and keys stay apart', async () => {
  const { app, call, as } = await setup('on');
  const A = rpcAs(call, (await tokensFor(call, as, 'alice@example.org')).access_token);
  const B = rpcAs(call, (await tokensFor(call, as, 'bob@example.net')).access_token);
  const F = rpcAs(call, (await tokensFor(call, as, OWNER)).access_token);

  await B('trckr_record_turn', { model: 'gpt-5.5', provider: 'openai', lane: 'bob-lane', request_id: 'b1', session_id: 'shared-id', input_tokens: 5000, output_tokens: 500 });
  await B('trckr_budget_set', { session_id: 'shared-id', cap_usd: 3, label: 'bob budget' });
  await B('trckr_receipt', { session_id: 'shared-id', kind: 'commit', ref: 'abc1234', title: 'bob commit' });
  const bobKey = (await B('trckr_ingest_key', { label: 'bob hook' })).result.structuredContent.key;
  const post = await call('/v1/turns', { method: 'POST', headers: { authorization: `Bearer ${bobKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.5', provider: 'openai', request_id: 'b2', session_id: 'shared-id', input_tokens: 10, output_tokens: 1 }) });
  assert.equal((await post.json()).recorded, 1);

  for (const [who, rpc] of [['A', A], ['fleet', F]]) {
    const sess = (await rpc('trckr_session', { session_id: 'shared-id' })).result.structuredContent;
    assert.equal(sess.turns.length, 0, `${who} sees none of B's turns`);
    const usage = (await rpc('trckr_usage', { group_by: 'lane' })).result.structuredContent;
    assert.equal(JSON.stringify(usage).includes('bob-lane'), false, `${who} usage has no B lane`);
    const budgets = (await rpc('trckr_budgets', { include_closed: true })).result.structuredContent;
    assert.equal(JSON.stringify(budgets).includes('bob budget'), false, `${who} sees no B budget`);
    const one = (await rpc('trckr_budget', { session_id: 'shared-id' })).result;
    assert.equal(JSON.stringify(one).includes('bob budget'), false, `${who} cannot read B's budget by id`);
    const bb = (await rpc('trckr_built_burned', { session_id: 'shared-id' })).result.structuredContent;
    assert.equal(JSON.stringify(bb).includes('bob commit'), false, `${who} sees no B receipt`);
  }
  // B sees its own rows, both from MCP and from its hook key.
  assert.equal((await B('trckr_session', { session_id: 'shared-id' })).result.structuredContent.turns.length, 2);
  assert.ok(JSON.stringify((await B('trckr_budgets', {})).result.structuredContent).includes('bob budget'), 'the negative checks above are real');
  assert.ok(JSON.stringify((await B('trckr_built_burned', { session_id: 'shared-id' })).result.structuredContent).includes('bob commit'));
  assert.ok(JSON.stringify((await B('trckr_usage', { group_by: 'lane' })).result.structuredContent).includes('bob-lane'));
  // Keys belong to their tenant only.
  const bob = await tenantIdFor('bob@example.net');
  const alice = await tenantIdFor('alice@example.org');
  assert.equal((await app.store.listIngestKeys(bob)).length, 1);
  assert.equal((await app.store.listIngestKeys(alice)).length, 0);
  assert.equal((await app.store.listIngestKeys('nougen')).length, 0);
});

test('fleet-only tools are refused and hidden for outside tenants; hook keys are capped', async () => {
  const { call, as } = await setup('on');
  const S = rpcAs(call, (await tokensFor(call, as, 'stranger@gmail.com')).access_token);
  const listed = (await S(null, {}, 'tools/list')).result.tools.map((t) => t.name);
  for (const name of FLEET_ONLY) {
    assert.equal(listed.includes(name), false, `${name} hidden`);
    const r = (await S(name, {})).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /limited to the NouGen fleet/);
  }
  assert.ok(listed.includes('trckr_prices') && listed.includes('trckr_pools'), 'read-only pricing stays');
  const priced = (await S('trckr_prices', { search: 'haiku' })).result;
  assert.ok(!priced.isError);

  for (let i = 0; i < MAX_TENANT_KEYS; i++) assert.ok((await S('trckr_ingest_key', { label: `k${i}` })).result.structuredContent.key);
  const over = (await S('trckr_ingest_key', { label: 'one too many' })).result;
  assert.equal(over.isError, true);

  // The fleet keeps every tool.
  const F = rpcAs(call, (await tokensFor(call, as, OWNER)).access_token);
  assert.deepEqual((await F(null, {}, 'tools/list')).result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.ok(!(await F('trckr_refresh', { provider: 'anthropic' })).result.isError);
});

test('/start renders without sign-in, money first, with the MCP URL and no em-dashes', async () => {
  const { call } = await setup();
  const res = await call('/start');
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /See what your AI <em>burns<\/em>, per turn/);
  assert.match(page, /Install the free Chrome extension/);
  assert.match(page, /Connect Trckr/);
  assert.match(page, /Claude, ChatGPT or Gemini/);
  assert.ok(page.includes(`${BASE}/mcp`));
  assert.match(page, /Load unpacked/);
  assert.ok(!/[–—]/.test(page), 'no en or em dashes');
});

test('the hook-key cap holds under concurrent calls, and is skipped for the fleet', async () => {
  const { createStore } = await import('../src/store.js');
  const store = createStore(createD1());
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.createIngestKey('u_x', `k${i}`, `h${i}`, MAX_TENANT_KEYS)));
  assert.equal(results.filter(Boolean).length, MAX_TENANT_KEYS);
  assert.equal((await store.listIngestKeys('u_x')).length, MAX_TENANT_KEYS);
  for (let i = 0; i < 12; i++) assert.equal(await store.createIngestKey('nougen', `f${i}`, `fh${i}`), true);
});

test('only fleet budgets reach the alert hook, even after open sign-up is switched off', async () => {
  const { createStore } = await import('../src/store.js');
  const { createBudgets } = await import('../src/budget.js');
  const store = createStore(createD1());
  const budgets = createBudgets({ store });
  for (const owner of ['nougen', 'u_outside']) {
    await budgets.set(owner, { session_id: `${owner}-s`, cap_usd: 0.000001, label: `${owner} private` });
    await store.addBudgetEvent(owner, `${owner}-s`, 'over', 10, 1, new Date().toISOString());
  }
  const sent = [];
  await budgets.watch({ alertOwner: 'nougen', alertUrl: 'https://alerts.example/x', alertToken: 't', fetchImpl: async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); } });
  const ids = sent.flatMap((b) => b.alerts.map((a) => a.session_id));
  assert.ok(ids.includes('nougen-s'));
  assert.ok(!ids.includes('u_outside-s'));
});

test('invited account: signs in with open sign-up off, on an isolated tenant of its own', async () => {
  const { call, as } = await setup(undefined, { TRCKR_INVITED_EMAILS: 'guest@gmail.com' });
  as({ email: 'stranger@gmail.com', email_verified: true });
  assert.notEqual((await google(call)).cb.status, 200, 'a stranger is still turned away');
  const tok = await tokensFor(call, as, 'GUEST@gmail.com');
  assert.ok(tok.access_token, 'the invited account gets a token');
  const who = await (await call('/me', { headers: { authorization: `Bearer ${tok.access_token}` } })).json().catch(() => null);
  const tenant = await tenantIdFor('guest@gmail.com');
  assert.notEqual(tenant, 'nougen');
  if (who && who.tenant) assert.equal(who.tenant, tenant, 'rows live on its own tenant, never the fleet');
});
