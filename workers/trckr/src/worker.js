// NouGen//Trckr Worker: MCP at /mcp, OAuth + Google sign-in, the live board, the per-turn
// ingest endpoint for hooks, and a cron that re-reads every provider's pricing page.
import { repriceUnpriced } from './reprice.js';
import { createAuth, sha256b64u } from './auth.js';
import { priceTurn } from './engine.js';
import { CACHE_VIEWS, checkCacheRange, viewRow } from './cacheRange.js';
import { accountingMeta } from './accounting.js';
import { createMcp, TOOLS } from './mcp.js';
import { fleetHistory, tenantHistory } from './history.js';
import { dedupeTurns } from './dedupe.js';
import { createBudgets, budgetText } from './budget.js';
import { iconResponse } from './icons.js';
import { MAX_RECEIPTS, normalizeReceipt } from './builtburned.js';
import { boardView, connectView, startView } from './pages.js';
import { SOURCES, refreshAll } from './pricing/pool.js';
import { createStore, easternDay } from './store.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
  'access-control-max-age': '86400',
};
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS, ...headers } });
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

// Filters the price board as you type. No data leaves the page.
const BOARD_JS = `(()=>{const q=document.getElementById('q');if(!q)return;q.addEventListener('input',()=>{const v=q.value.trim().toLowerCase();for(const d of document.querySelectorAll('details.prov')){let any=false;for(const r of d.querySelectorAll('tbody tr')){const hit=!v||r.dataset.q.includes(v);r.hidden=!hit;any||=hit;}d.hidden=!any;if(v&&any)d.open=true;}});})();`;

const LOCAL_TURN_LIMIT = 500;

// "How do I use this server": built from the live TOOLS list so it cannot drift from /mcp.
export function buildHelp(base) {
  return {
    service: 'nougen-trckr',
    summary: 'NouGen Trckr: per-turn token usage and cost ledger with provider prices read from their own pricing pages.',
    connect: {
      mcp_endpoint: `${base}/mcp`,
      transport: 'streamable-http (POST JSON-RPC)',
      auth: 'OAuth sign-in (Google) for the MCP; an ingest key (Authorization: Bearer trk_...) for POST /v1/turns.',
      connect_page: `${base}/connect`,
    },
    endpoints: {
      '/mcp': 'MCP JSON-RPC endpoint (needs a token)',
      '/healthz': 'Liveness (200 when up)',
      '/help': 'This page',
      '/connect': 'How to connect a client',
      '/start': 'Three-step onboarding: install the extension, connect, watch the cost per turn',
      '/v1/turns': 'POST: batch ingest of turns, up to 500 per request (ingest key)',
      '/v1/prices': 'GET: the price pools in force',
      '/v1/history': 'GET ?window=24h|7d|30d|1y: spend history (fleet: committed dailies; other accounts: their own turns). OAuth bearer or ingest key',
      '/v1/budget': 'GET or POST: budgets',
      '/v1/receipts': 'POST: what sessions built (merged PRs, deploys, shards, commits), up to 500 per request, idempotent (ingest key)',
    },
    notes: ['Use a custom User-Agent: the edge blocks default library agents with error 1010.'],
    tools: TOOLS.map((t) => ({ name: t.name, description: String(t.description || '').split(/(?<=[.!?])\s/)[0] })),
  };
}

export function makeApp(env, deps = {}) {
  const store = deps.store || createStore(env.DB);
  const tenant = env.TRCKR_TENANT || 'nougen';
  // Off unless set: allowlisted accounts only, every caller on the fleet tenant, exactly as before.
  const openSignup = ['on', 'true', '1', 'yes'].includes(String(env.TRCKR_OPEN_SIGNUP || '').trim().toLowerCase());
  const baseFor = (req) => (env.PUBLIC_BASE_URL || new URL(req.url).origin).replace(/\/$/, '');
  // TRCKR_SIGNING_SECRET wins when set; otherwise the Worker mints its own once and keeps it in D1.
  let secretP;
  const signingSecret = () => (secretP ||= env.TRCKR_SIGNING_SECRET ? Promise.resolve(env.TRCKR_SIGNING_SECRET) : store.signingSecret());
  const authFor = async (base) =>
    createAuth({
      base,
      googleId: env.GOOGLE_CLIENT_ID,
      googleSecret: env.GOOGLE_CLIENT_SECRET,
      allowedEmails: env.TRCKR_ALLOWED_EMAILS,
      invitedEmails: env.TRCKR_INVITED_EMAILS,
      signingSecret: await signingSecret(),
      googleRedirect: env.GOOGLE_REDIRECT_URI,
      googleExchange: deps.googleExchange,
      openSignup,
      fleetTenant: tenant,
      now: deps.now,
    });
  const budgets = createBudgets({ store });
  // One MCP per tenant, built on first use: each signed-in account reads and writes only its own rows.
  const mcps = new Map();
  // Fleet history reads the public repo's committed dailies, cached with the Workers Cache API.
  const historyCache = () => (deps.historyCache !== undefined ? deps.historyCache : globalThis.caches?.default || null);
  const history = (a) => fleetHistory({ fetchImpl: deps.historyFetch || deps.fetchImpl || ((...x) => globalThis.fetch(...x)), cache: historyCache(), token: env.TRCKR_GITHUB_TOKEN, now: deps.now ? new Date(deps.now()) : new Date(), ...a });
  const mcpFor = (who) => {
    if (!mcps.has(who.tenant)) mcps.set(who.tenant, createMcp({ store, tenant: who.tenant, fleet: who.fleet, fetchImpl: deps.fetchImpl, canRefresh: env.TRCKR_REFRESH !== 'off', history }));
    return mcps.get(who.tenant);
  };

  async function pools() {
    return Promise.all(SOURCES.map(async (s) => ({ id: s.id, label: s.label, page: s.page, snapshot: await store.latestSnapshot(s.id), last: await store.lastFetch(s.id) })));
  }

  async function keyOwner(req) {
    const [scheme, key] = (req.headers.get('authorization') || '').split(' ');
    return scheme === 'Bearer' && key?.startsWith('trk_') ? store.ingestOwner(await sha256b64u(key)) : null;
  }
  const badKey = () => json(401, { error: 'invalid_key', hint: 'Mint one with the trckr_ingest_key tool and send it as Authorization: Bearer <key>.' });

  // Hooks and watchers: GET ?session_id= checks; POST {session_id, cap_usd?, warn_pct?, stop_rule?, label?, usage?, close?} sets or reports.
  async function budgetApi(req, url) {
    const who = await keyOwner(req);
    if (!who) return badKey();
    let a = { session_id: url.searchParams.get('session_id') };
    if (req.method === 'POST') {
      try {
        a = await req.json();
      } catch {
        return json(400, { error: 'invalid_json' });
      }
    }
    if (!a?.session_id) return json(400, { error: 'session_id is required' });
    const session_id = String(a.session_id).slice(0, 200);
    try {
      if (a.close) return json(200, (await budgets.close(who.owner, session_id)) || { session_id, state: 'none', stop: false, warn: false });
      if (a.cap_usd !== undefined) await budgets.set(who.owner, { ...a, session_id });
      if (a.usage) await budgets.rollup(who.owner, session_id, a.usage, who.label);
    } catch (err) {
      return json(400, { error: String(err?.message || err).slice(0, 200) });
    }
    const b = await budgets.evaluate(who.owner, session_id);
    return json(200, b ? { ...b, text: budgetText(b) } : { session_id, state: 'none', stop: false, warn: false });
  }

  async function ingest(req) {
    const who = await keyOwner(req);
    if (!who) return badKey();
    let body;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: 'invalid_json' });
    }
    const list = Array.isArray(body) ? body : Array.isArray(body?.turns) ? body.turns : [body];
    if (list.length > LOCAL_TURN_LIMIT) return json(413, { error: `at most ${LOCAL_TURN_LIMIT} turns per request` });
    const out = [];
    for (const t of list) {
      if (!t || !t.model) {
        out.push({ ok: false, error: 'model is required' });
        continue;
      }
      let p, meta, rec;
      try {
        const lane = String(t.lane || who.label).slice(0, 80);
        checkCacheRange(t);
        meta = accountingMeta(t, { lane, request_id: t.request_id ? String(t.request_id).slice(0, 200) : null, session_id: t.session_id ? String(t.session_id).slice(0, 200) : null, client: t.client ? String(t.client).slice(0, 60) : null });
        p = await priceTurn(store, t);
        rec = await store.recordTurn(who.owner, meta, p);
      } catch (err) {
        out.push({ ok: false, request_id: t.request_id || null, error: String(err?.message || err).slice(0, 200) });
        continue;
      }
      if (rec.retained) {
        // An estimate replayed after reconciliation changes nothing: report the row it kept.
        const r = rec.retained;
        out.push({ ok: true, request_id: rec.request_id, status: r.status, cost_usd: r.cost_usd, accounting: rec.accounting, receipt_id: rec.receipt_id, retained: true, tokens: r.tokens, ...(r.unknown.length ? { unknown: r.unknown } : {}), source_url: r.source_url, fetched_at: r.fetched_at });
        continue;
      }
      const range = rec.accounting === 'estimated' ? { cost_low_usd: meta.cost_low_nano === null ? p.cost_usd : meta.cost_low_nano / 1e9, cost_high_usd: meta.cost_high_nano === null ? p.cache_range?.low_cost_usd ?? p.cost_usd : meta.cost_high_nano / 1e9 } : {};
      out.push({ ok: true, request_id: rec.request_id, status: p.status, cost_usd: p.cost_usd, accounting: rec.accounting, receipt_id: rec.receipt_id, ...range, ...(p.cache_range ? { cache_range: p.cache_range } : {}), ...(meta.unknown.length ? { unknown: meta.unknown } : {}), source_url: p.price?.ref?.source_url || null, fetched_at: p.price?.ref?.fetched_at || null });
    }
    const sessions = [...new Set(list.map((t) => t?.session_id).filter(Boolean).map((x) => String(x).slice(0, 200)))];
    const budget = {};
    for (const sid of sessions) {
      const b = await budgets.evaluate(who.owner, sid);
      if (b) budget[sid] = { state: b.state, stop: b.stop, warn: b.warn, pct: b.pct, spent_usd: b.spent_usd, billed_usd: b.billed_usd, estimated_usd: b.estimated_usd, cap_usd: b.cap_usd, text: budgetText(b) };
    }
    return json(200, { recorded: out.filter((x) => x.ok).length, turns: out, ...(sessions.length ? { budget } : {}) });
  }

  // Built vs burned: receipts a hook discovered in a transcript. Body: an array, or {receipts: [...]}.
  async function receiptsApi(req) {
    const who = await keyOwner(req);
    if (!who) return badKey();
    let body;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: 'invalid_json' });
    }
    const list = Array.isArray(body) ? body : Array.isArray(body?.receipts) ? body.receipts : [body];
    if (list.length > MAX_RECEIPTS) return json(413, { error: `at most ${MAX_RECEIPTS} receipts per request` });
    const good = [];
    const out = [];
    for (const r of list) {
      try {
        good.push(normalizeReceipt(r, { session_id: body?.session_id, source: who.label }));
      } catch (err) {
        out.push({ ok: false, kind: r?.kind ?? null, ref: r?.ref ?? null, error: String(err?.message || err).slice(0, 200) });
      }
    }
    const saved = await store.recordReceipts(who.owner, good);
    for (const x of saved) out.push({ ok: true, ...x });
    return json(200, { recorded: saved.filter((x) => x.new).length, duplicates: saved.filter((x) => !x.new).length, rejected: list.length - good.length, receipts: out });
  }

  async function handleMcp(req, auth) {
    const who = await auth.bearer(req);
    if (!who) return json(401, { error: 'invalid_token' }, { 'www-authenticate': auth.challengeFor('/mcp') });
    const mcp = mcpFor(who);
    if (req.method === 'GET') return json(405, { error: 'SSE stream not offered; POST JSON-RPC to /mcp' }, { allow: 'POST' });
    if (req.method === 'DELETE') return new Response(null, { status: 204, headers: CORS });
    let msg;
    try {
      msg = await req.json();
    } catch {
      return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => mcp.rpc(m)))).filter(Boolean);
      return out.length ? json(200, out) : new Response(null, { status: 202, headers: CORS });
    }
    const out = await mcp.rpc(msg);
    return out ? json(200, out) : new Response(null, { status: 202, headers: CORS });
  }

  async function fetch(req, ctx) {
    const url = new URL(req.url);
    const base = baseFor(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') {
      const icon = iconResponse(url.pathname);
      if (icon) return icon;
    }
    if (url.pathname === '/healthz') {
      let missing = [];
      try {
        missing = await store.missingTables();
      } catch (e) {
        return json(503, { ok: false, service: 'nougen-trckr', error: 'database unreachable' });
      }
      if (missing.length) {
        return json(503, { ok: false, service: 'nougen-trckr', error: 'schema behind code', missing_tables: missing, hint: 'run: wrangler d1 migrations apply nougen-trckr --remote' });
      }
      return json(200, { ok: true, service: 'nougen-trckr' });
    }
    if (url.pathname === '/help' && req.method === 'GET') return json(200, buildHelp(base));
    if (url.pathname === '/assets/trckr.js') return new Response(BOARD_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
    if (url.pathname === '/start' || url.pathname === '/start/') return new Response(startView({ base, extensionUrl: env.TRCKR_EXTENSION_URL || null }), { headers: PAGE_HEADERS });
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\nDisallow: /mcp\n', { headers: { 'content-type': 'text/plain' } });

    const auth = await authFor(base);
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') return handleMcp(req, auth);
    const handled = await auth.handle(req);
    if (handled) return handled;

    if (url.pathname === '/v1/turns' && req.method === 'POST') return ingest(req);
    if (url.pathname === '/v1/receipts' && req.method === 'POST') return receiptsApi(req);
    if (url.pathname === '/v1/budget' && (req.method === 'GET' || req.method === 'POST')) return budgetApi(req, url);
    if (url.pathname === '/v1/history' && req.method === 'GET') {
      // OAuth bearer (extension, MCP clients) or an ingest key. Only the fleet tenant reads dailies.
      let who = await auth.bearer(req);
      if (!who) {
        const k = await keyOwner(req);
        if (k) who = { tenant: k.owner, fleet: k.owner === tenant };
      }
      if (!who) return json(401, { error: 'invalid_token' });
      const a = { window: url.searchParams.get('window') || undefined, since: url.searchParams.get('since') || undefined, until: url.searchParams.get('until') || undefined };
      if (!a.window && !a.since) a.window = '7d';
      try {
        return json(200, who.fleet ? await history(a) : await tenantHistory(store, who.tenant, a));
      } catch (err) {
        return json(400, { error: String(err?.message || err).slice(0, 200) });
      }
    }
    if (url.pathname === '/v1/prices' && req.method === 'GET') {
      const ps = await pools();
      return json(200, {
        providers: ps.map((p) => ({ provider: p.id, label: p.label, page_url: p.page, read: !!p.snapshot, source_url: p.snapshot?.source_url || null, fetched_at: p.snapshot?.fetched_at || null, last_seen_at: p.snapshot?.last_seen_at || null, snapshot_id: p.snapshot?.snapshot_id || null, models: p.snapshot?.models || [] })),
      });
    }

    if (url.pathname === '/' || url.pathname === '/connect') {
      const me = await auth.webIdentity(req);
      const user = me?.email || null;
      if (url.pathname === '/connect') return new Response(connectView({ base, user, open: openSignup }), { headers: PAGE_HEADERS });
      const ps = await pools();
      if (!ps.some((p) => p.snapshot) && ctx?.waitUntil) ctx.waitUntil(refreshAll(store, { fetchImpl: deps.fetchImpl }));
      let usage = null;
      let turns = [];
      let days = [];
      const asked = url.searchParams.get('cache');
      const cache = CACHE_VIEWS.includes(asked) ? asked : 'high';
      if (user) {
        const dayStart = new Date(Date.now() - 36 * 3600000).toISOString();
        const today = easternDay(new Date().toISOString());
        const byDay = await store.usage(me.tenant, { group_by: 'day', since: new Date(Date.now() - 14 * 86400000).toISOString(), cache });
        usage = { today: byDay.find((d) => d.key === today) || null };
        days = byDay;
        turns = (await store.listTurns(me.tenant, { since: dayStart, limit: 40 })).map((r) => viewRow(r, cache));
      }
      return new Response(boardView({ base, user, pools: ps, usage, turns, days, cache, sample: deps.sampleNote }), { headers: PAGE_HEADERS });
    }
    return json(404, { error: 'not_found' });
  }

  // Extra lanes that carry a machine's own usage, e.g. {"new-lane":"blade1tb"} (see dedupe.js).
  const dedupe = () => dedupeTurns(store, { extraLanes: env.TRCKR_LANE_MACHINES ? JSON.parse(env.TRCKR_LANE_MACHINES) : {} });
  // Two crons: prices every 30 minutes, the model-free budget watcher every 5. No cron given (tests) runs both.
  async function scheduled(cron) {
    // Only the fleet's own budgets page the fleet's alert hook, whether or not sign-up is open now:
    // outside accounts made while it was on keep their rows after it is switched off.
    const watch = () => budgets.watch({ alertOwner: tenant, alertUrl: env.TRCKR_ALERT_URL, alertToken: env.TRCKR_ALERT_TOKEN, fetchImpl: deps.alertFetch || deps.fetchImpl || ((...a) => globalThis.fetch(...a)) });
    // Repeats are marked first, so one request filed twice cannot trip a budget. A failed pass still
    // lets the budgets run, then shows up as a failed cron.
    const dedupeThenWatch = async () => {
      const failed = await dedupe().then(() => null, (e) => e);
      const watched = await watch();
      if (failed) throw failed;
      return watched;
    };
    if (cron === '*/5 * * * *') {
      await repriceUnpriced(store);
      return dedupeThenWatch();
    }
    const prices = await refreshAll(store, { fetchImpl: deps.fetchImpl });
    await repriceUnpriced(store);
    // The 5-minute cron also fires at :00 and :30, and it alone checks budgets, after marking repeats.
    if (!cron) await dedupeThenWatch();
    return prices;
  }

  return { fetch, store, scheduled };
}

export default {
  fetch: (req, env, ctx) => makeApp(env).fetch(req, ctx),
  scheduled: (event, env, ctx) => ctx.waitUntil(makeApp(env).scheduled(event?.cron)),
};
