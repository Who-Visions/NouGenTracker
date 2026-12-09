// Connect Trckr, end to end, against the real Trckr worker run in-process: registration, Google
// sign-in (stubbed exchange), consent, PKCE token, then the same MCP tools the popup reads.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createD1 } from '../../workers/trckr/dev/d1shim.mjs';
import { makeApp } from '../../workers/trckr/src/worker.js';
import { fixtureFetch } from '../../workers/trckr/test/helpers.mjs';

const A = createRequire(import.meta.url)('../lib/account.js');
const BASE = 'https://trckr.nougenai.com';
const OWNER = 'owner@example.com';
const REDIRECT = 'https://abcdefghijklmnop.chromiumapp.org/trckr'; // what chrome.identity.getRedirectURL('trckr') returns

async function worker({ email = OWNER, open } = {}) {
  const env = { DB: createD1(), PUBLIC_BASE_URL: BASE, TRCKR_SIGNING_SECRET: 's', TRCKR_ALLOWED_EMAILS: OWNER, GOOGLE_CLIENT_ID: 'gid', GOOGLE_REDIRECT_URI: 'https://eye.nougenai.com/oauth/google/callback', ...(open ? { TRCKR_OPEN_SIGNUP: open } : {}) };
  const app = makeApp(env, { fetchImpl: fixtureFetch(), googleExchange: async () => ({ email, email_verified: true }) });
  await app.scheduled();
  return (url, init) => app.fetch(new Request(url, init), { waitUntil() {} });
}

// What launchWebAuthFlow does in Chrome: follow the sign-in pages to the final redirect.
async function browserSignIn(f, url) {
  const login = await (await f(url)).text();
  const google = new URL(login.match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)[1].replace(/&#38;/g, '&'));
  const consent = await (await f(`${BASE}/oauth/google/callback?code=g&state=${encodeURIComponent(google.searchParams.get('state'))}`)).text();
  assert.match(consent, /NouGen Trckr extension would like access/);
  const token = consent.match(/name="token" value="([^"]+)"/)[1];
  const allowed = await (await f(`${BASE}/oauth/consent`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, decision: 'allow' }) })).text();
  return allowed.match(/url=([^"]+)"/)[1].replace(/&#38;/g, '&');
}

test('Connect Trckr signs in with PKCE and reads live spend, cache rate and budgets', async () => {
  const f = await worker();
  const clientId = await A.register(BASE, REDIRECT, f);
  const { verifier, challenge } = await A.pkce();
  const back = await browserSignIn(f, A.authorizeUrl(BASE, { clientId, redirectUri: REDIRECT, challenge, state: 'st8' }));
  assert.ok(back.startsWith(REDIRECT));
  assert.throws(() => A.parseCallback(back, 'other'), /state/);
  const tok = await A.exchange(BASE, { code: A.parseCallback(back, 'st8'), verifier, redirectUri: REDIRECT }, f);
  assert.ok(tok.access_token && tok.refresh_token && tok.expires_at > Date.now());

  const now = new Date();
  await A.callTool(BASE, tok.access_token, 'trckr_budget_set', { session_id: 'blade-1', cap_usd: 1, label: 'Blade build' }, f);
  await A.callTool(BASE, tok.access_token, 'trckr_record_turn', { model: 'claude-opus-5-5', provider: 'anthropic', lane: 'blade', request_id: 'r1', session_id: 'blade-1', at: now.toISOString(), input_tokens: 2000, cache_read_tokens: 98000, output_tokens: 1000 }, f);

  // A free-plan turn (Muse on meta-free) is list price as shadow, $0 billed.
  await A.callTool(BASE, tok.access_token, 'trckr_record_turn', { model: 'claude-opus-5-5', provider: 'anthropic', lane: 'meta-app', client: 'muse', plan: 'meta-free', request_id: 'm1', session_id: 'muse-1', at: now.toISOString(), input_tokens: 100000, output_tokens: 0 }, f);

  const s = await A.snapshot(BASE, tok.access_token, f, now);
  assert.equal(s.today.turns, 2);
  assert.equal(Math.round(s.today.shadow_cost_usd * 1e6), 400000);
  assert.equal(Math.round(s.today.actual_cost_usd * 1e6), 47600);
  // 2,000 x $4 + 98,000 x $0.20 + 1,000 x $20 per million = $0.008 + $0.0196 + $0.02
  assert.equal(Math.round(s.today.cost_usd * 1e6), 447600);
  assert.equal(s.today.cache_rate, 98000 / 200000);
  assert.equal(s.today.models[0].key, 'claude-opus-5-5');
  assert.equal(s.budgets[0].scope, 'cloud');
  assert.equal(s.budgets[0].session_id, 'blade-1');
  assert.equal(s.budgets[0].label, 'Blade build');
  assert.ok(s.week.cost_usd >= s.today.cost_usd);
  assert.equal(Math.round(s.today.billed_cost_usd * 1e6), 47600);
  assert.equal(s.today.estimated_cost_usd, 0);

  // A locally counted turn (a chat app that cannot see its own usage) shows apart from the bill.
  await A.callTool(BASE, tok.access_token, 'trckr_record_turn', { model: 'claude-opus-5-5', provider: 'anthropic', lane: 'chatgpt-web', accounting: 'estimated', session_id: 'web-1', at: now.toISOString(), input_tokens: 25000, cost_low_usd: 0.05, cost_high_usd: 0.2 }, f);
  const s2 = await A.snapshot(BASE, tok.access_token, f, now);
  assert.equal(Math.round(s2.today.billed_cost_usd * 1e6), 47600);
  assert.equal(Math.round(s2.today.estimated_cost_usd * 1e6), 100000);
  assert.deepEqual([Math.round(s2.today.estimated_low_usd * 1e6), Math.round(s2.today.estimated_high_usd * 1e6)], [50000, 200000]);

  // Built vs burned: the latest sessions as "<label>: $X burned, N built", from the same snapshot.
  await A.callTool(BASE, tok.access_token, 'trckr_receipt', { session_id: 'blade-1', receipts: [{ kind: 'pr_merged', ref: 'a'.repeat(40) }, { kind: 'deploy', ref: 'v-1' }] }, f);
  await A.callTool(BASE, tok.access_token, 'trckr_receipt', { session_id: 'blade-1', kind: 'deploy', ref: 'v-1' }, f);
  const s3 = await A.snapshot(BASE, tok.access_token, f, now);
  assert.equal(s3.built_burned.length, 3);
  assert.equal(s3.built_burned[0].session_id, 'web-1');
  const blade = s3.built_burned.find((x) => x.session_id === 'blade-1');
  assert.equal(blade.built, 2);
  assert.equal(blade.line, 'Blade build: $0.05 burned, 2 built');
  assert.equal(s.built_burned.find((x) => x.session_id === 'blade-1').built, 0);
  assert.deepEqual(A.builtBurnedRows(null), []);

  const again = await A.refresh(BASE, tok.refresh_token, f);
  assert.ok(again.access_token);
  await assert.rejects(A.callTool(BASE, 'not-a-token', 'trckr_budgets', {}, f), (e) => e.code === 401);
});

test('Eastern midnight is computed in New York time', () => {
  assert.equal(A.easternMidnight(new Date('2026-12-07T19:44:00Z')), '2026-12-07T05:00:00.000Z');
  assert.equal(A.easternMidnight(new Date('2026-12-07T03:00:00Z')), '2026-12-06T05:00:00.000Z');
  assert.equal(A.easternMidnight(new Date('2026-07-04T12:00:00Z')), '2026-07-04T04:00:00.000Z');
});

test('any Google account can connect when open sign-up is on, and Get a hook key works for it', async () => {
  const f = await worker({ email: 'prospect@gmail.com', open: 'on' });
  const clientId = await A.register(BASE, REDIRECT, f);
  const { verifier, challenge } = await A.pkce();
  const back = await browserSignIn(f, A.authorizeUrl(BASE, { clientId, redirectUri: REDIRECT, challenge, state: 'p1' }));
  const tok = await A.exchange(BASE, { code: A.parseCallback(back, 'p1'), verifier, redirectUri: REDIRECT }, f);
  const got = await A.hookKey(BASE, tok.access_token, A.browserName({ userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36' }), f);
  assert.equal(got.label, 'Chrome extension');
  assert.ok(got.key.startsWith('trk_'));
  const now = new Date();
  const post = await f(`${BASE}/v1/turns`, { method: 'POST', headers: { authorization: `Bearer ${got.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', provider: 'anthropic', request_id: 'x1', session_id: 'p', at: now.toISOString(), input_tokens: 1000, output_tokens: 100 }) });
  assert.equal((await post.json()).recorded, 1);
  const s = await A.snapshot(BASE, tok.access_token, f, now);
  assert.equal(s.today.turns, 1, 'the hook turn lands in the prospect own ledger');
});

test('browserName labels the hook key by browser', () => {
  assert.equal(A.browserName({ userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36 Edg/131.0' }), 'Edge');
  assert.equal(A.browserName({ brave: {}, userAgent: 'Chrome/131' }), 'Brave');
  assert.equal(A.browserName({ userAgentData: { brands: [{ brand: 'Google Chrome' }] }, userAgent: '' }), 'Chrome');
  assert.equal(A.browserName({ userAgent: 'Mozilla/5.0 Chrome/131.0 OPR/115.0' }), 'Opera');
  assert.equal(A.browserName({}), 'Browser');
});

test('popup copy: any Google account, a hook key button, a /start link, no long dashes', () => {
  const html = readFileSync(new URL('../popup.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(html, /Works with any Google account/);
  assert.match(js, /Works with any Google account/);
  assert.match(js, /Get a hook key/);
  assert.match(html, /trckr\.nougenai\.com\/start/);
  assert.ok(!/[\u2013\u2014]/.test(html + js));
});
