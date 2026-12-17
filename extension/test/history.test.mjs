// The account panel's history tabs: the fleet account's 24h comes from the committed dailies on
// day one, an outside account sees only its own Trckr turns, and the popup draws the tabs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { createD1 } from '../../workers/trckr/dev/d1shim.mjs';
import { makeApp } from '../../workers/trckr/src/worker.js';
import { fixtureFetch } from '../../workers/trckr/test/helpers.mjs';

const A = createRequire(import.meta.url)('../lib/account.js');
const BASE = 'https://trckr.nougenai.com';
const OWNER = 'owner@example.com';
const REDIRECT = 'https://abcdefghijklmnop.chromiumapp.org/trckr';
const ROOT = new URL('../../', import.meta.url);
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

let JSDOM = null;
for (const base of [process.env.JSDOM_DIR, process.cwd()].filter(Boolean)) {
  try { ({ JSDOM } = createRequire(join(base, 'noop.js'))('jsdom')); break; } catch (_) { /* next */ }
}
const skip = JSDOM ? false : 'jsdom not installed (npm install)';

// The public repo's git tree and raw files, served from this checkout.
function dailiesFetch() {
  const files = [];
  for (const m of readdirSync(new URL('dailies/', ROOT), { withFileTypes: true })) {
    if (!m.isDirectory()) continue;
    for (const f of readdirSync(new URL(`dailies/${m.name}/`, ROOT))) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) files.push(`dailies/${m.name}/${f}`);
  }
  return async (url) => {
    if (url.includes('/git/trees/')) return Response.json({ sha: 't', tree: files.map((path) => ({ path, type: 'blob', sha: path })) });
    const m = /raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(dailies\/.+)$/.exec(url);
    return m ? new Response(readFileSync(new URL(m[1], ROOT))) : new Response('', { status: 404 });
  };
}

async function signedIn(email, open) {
  const env = { DB: createD1(), PUBLIC_BASE_URL: BASE, TRCKR_SIGNING_SECRET: 's', TRCKR_ALLOWED_EMAILS: OWNER, GOOGLE_CLIENT_ID: 'gid', GOOGLE_REDIRECT_URI: 'https://eye.nougenai.com/oauth/google/callback', ...(open ? { TRCKR_OPEN_SIGNUP: 'on' } : {}) };
  const app = makeApp(env, { fetchImpl: fixtureFetch(), historyFetch: dailiesFetch(), historyCache: null, googleExchange: async () => ({ email, email_verified: true }), now: () => Date.parse('2026-12-08T20:00:00Z') });
  await app.scheduled();
  const f = (url, init) => app.fetch(new Request(url, init), { waitUntil() {} });
  const clientId = await A.register(BASE, REDIRECT, f);
  const { verifier, challenge } = await A.pkce();
  const login = await (await f(A.authorizeUrl(BASE, { clientId, redirectUri: REDIRECT, challenge, state: 's' }))).text();
  const google = new URL(login.match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)[1].replace(/&#38;/g, '&'));
  const consent = await (await f(`${BASE}/oauth/google/callback?code=g&state=${encodeURIComponent(google.searchParams.get('state'))}`)).text();
  const token = consent.match(/name="token" value="([^"]+)"/)[1];
  const allowed = await (await f(`${BASE}/oauth/consent`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, decision: 'allow' }) })).text();
  const back = allowed.match(/url=([^"]+)"/)[1].replace(/&#38;/g, '&');
  const tok = await A.exchange(BASE, { code: A.parseCallback(back, 's'), verifier, redirectUri: REDIRECT }, f);
  return { f, access: tok.access_token };
}

test('fleet account: the snapshot carries 24h from the dailies; other windows load by tab', async () => {
  const { f, access } = await signedIn(OWNER);
  const s = await A.snapshot(BASE, access, f, new Date('2026-12-08T20:00:00Z'));
  const h = s.history['24h'];
  assert.equal(h.source, 'dailies');
  assert.equal(h.since, '2026-12-07');
  assert.equal(h.until, '2026-12-08');
  assert.ok(h.list_cost_usd > 0 && h.no_cache_cost_usd >= h.list_cost_usd);
  const v = A.historyView(h);
  assert.deepEqual(v.tiles.map((t) => t.label), ['List-price spend', 'With no cache', 'Cache saved', 'Cache rate', 'Tokens', 'Invocations']);
  assert.match(v.small[0], /^Source: NouGen fleet dailies, 2026-12-07 to 2026-12-08\.$/);
  assert.deepEqual(v.breakdown.map((r) => r.label).filter((l) => !l.startsWith('Reasoning')),
    ['Calls', 'Input', 'Cache read', 'Cache write', 'Output', 'Total', 'Cost with no cache', 'Cost with cache', 'Saved by cache', 'Exact / Antigravity, from transcript size']);
  assert.ok(v.breakdown.every((r) => r.tokens !== 'n/a' && r.usd !== 'n/a'));
  assert.match(v.small[1], /days covered/);
  const week = await A.history(BASE, access, '7d', f);
  assert.equal(week.since, '2026-12-01');
  assert.ok(week.list_cost_usd >= h.list_cost_usd);
});

test('outside account: history is its own Trckr turns, never the fleet dailies', async () => {
  const { f, access } = await signedIn('stranger@example.org', true);
  const s = await A.snapshot(BASE, access, f, new Date('2026-12-08T20:00:00Z'));
  const h = s.history['24h'];
  assert.equal(h.source, 'trckr_turns');
  assert.equal(h.list_cost_usd, 0);
  assert.match(A.historyView(h).small[0], /your Trckr turns/);
});

test('popup draws 24h / 7d / 30d / 1y tabs with source and missing days in small text', { skip }, async () => {
  const dom = new JSDOM(src('popup.html').replace(/<script[^>]*><\/script>/g, ''), { runScripts: 'outside-only', url: 'chrome-extension://x/popup.html' });
  const w = dom.window;
  const hist = { source: 'dailies', window: '24h', since: '2026-12-07', until: '2026-12-08', list_cost_usd: 265.85, no_cache_cost_usd: 2375.96, savings_usd: 2110.11, savings_pct: 0.888, cache_rate: 0.95, tokens: 721755094, confidence: 0.993, invocations: 3000, machines_covered: 3, days_expected: 2, days_covered: 2, days_missing: 0, machines: [{ machine: 'blade1tb', list_cost_usd: 200, days_covered: 2, days_missing: 0 }], models: [{ model: 'claude-opus-5-5', list_cost_usd: 180 }] };
  const week = { ...hist, window: '7d', since: '2026-12-01', days_expected: 8, days_covered: 6, days_missing: 2 };
  const sent = [];
  const snapshot = { at: '2026-12-08T20:00:00Z', today: { cost_usd: 1, models: [], more_models: 0 }, week: { days: [] }, budgets: [], budget_count: 0, built_burned: [], history: { '24h': hist } };
  w.chrome = {
    runtime: { sendMessage(msg, cb) { sent.push(msg); cb(msg.type === 'account' ? { connected: true, snapshot } : msg.type === 'history' ? { history: week } : msg.type === 'ledger' ? { turns: [] } : null); } },
    storage: { local: { async get() { return {}; }, async set() {} } },
  };
  for (const f of ['lib/pricing.js', 'lib/rollup.js', 'lib/themes.js', 'lib/account.js', 'popup.js']) w.eval(src(f));
  const tick = () => new Promise((r) => setTimeout(r, 20));
  await tick();
  const d = w.document;
  assert.deepEqual([...d.querySelectorAll('.tabs button')].map((b) => b.textContent), ['24h', '7d', '30d', '1y']);
  assert.equal(d.querySelector('.tabs button[aria-selected="true"]').textContent, '24h');
  assert.match(d.getElementById('hist').textContent, /\$265\.85/);
  assert.match(d.getElementById('hist').textContent, /\$2,375\.96/);
  assert.match(d.querySelector('#hist .small').textContent, /Source: NouGen fleet dailies/);
  assert.ok(!sent.some((m) => m.type === 'history'), '24h comes with the snapshot, no extra call');
  d.querySelector('.tabs button[data-w="7d"]').click();
  await tick();
  assert.deepEqual(sent.filter((m) => m.type === 'history').map((m) => m.window), ['7d']);
  assert.match(d.getElementById('hist').textContent, /6 of 8 days covered, 2 missing/);
  assert.ok(!/[\u2013\u2014]/.test(d.getElementById('acct').innerHTML), 'no long dashes in the panel');
});
