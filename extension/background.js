// Service worker: Trckr price cache, the local turn ledger, and optional turn upload to Trckr.
importScripts('lib/pricing.js', 'lib/rollup.js', 'lib/account.js');
const A = globalThis.NouGenTrckrAccount; // set by lib/account.js

const TRCKR = 'https://trckr.nougenai.com';
const PRICE_TTL_MS = 30 * 60000; // Trckr re-reads provider pages every 30 minutes
const KEEP_MS = 2 * 366 * 86400000; // two years: enough for this year's and last year's roll-ups

async function getPrices(force = false) {
  const { prices } = await chrome.storage.local.get('prices');
  if (!force && prices && Date.now() - prices.read_at < PRICE_TTL_MS) return prices.body;
  try {
    const r = await fetch(`${TRCKR}/v1/prices`, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const body = await r.json();
    await chrome.storage.local.set({ prices: { body, read_at: Date.now() } });
    return body;
  } catch (e) {
    return prices ? prices.body : null; // stale beats nothing; the overlay shows the read time
  }
}

// The only fields a ledger row may hold: numbers and identifiers. Anything else a caller sends
// is dropped here, so a later change elsewhere cannot put text into storage.
const NUM = ['index', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens'];
const ID = /^[\w.:|\/@+ -]{1,200}$/;
const id = (v, n = 200) => (typeof v === 'string' && v.length <= n && ID.test(v) ? v : null);
function cleanRow(t) {
  if (!t || !id(t.key) || !id(t.at, 40) || Number.isNaN(Date.parse(t.at))) return null;
  const row = {
    key: t.key, at: t.at, host: id(t.host, 80), app: id(t.app, 40), session: id(t.session), provider: id(t.provider, 40),
    model: id(t.model, 80), model_label: id(t.model_label, 40), estimated: t.estimated === true,
    cost_nano: typeof t.cost_nano === 'string' && /^\d{1,20}$/.test(t.cost_nano) ? t.cost_nano : null,
    price_source: typeof t.price_source === 'string' && /^https:\/\/[\w.\/-]{1,200}$/.test(t.price_source) ? t.price_source : null,
    price_read_at: id(t.price_read_at, 40),
  };
  for (const k of NUM) row[k] = Number.isSafeInteger(t[k]) && t[k] >= 0 ? t[k] : 0;
  return row;
}

// Per-chat bookkeeping the content script keeps (chat id and reply times). Drop records last
// touched before `before`, or all of them when no cutoff is given.
async function dropSeen(before) {
  const all = await chrome.storage.local.get(null);
  const old = Object.keys(all).filter((k) => k.startsWith('seen:') && (!before || !(all[k].touched >= before)));
  if (old.length) await chrome.storage.local.remove(old);
}

async function addTurns(turns) {
  turns = (turns || []).map(cleanRow).filter(Boolean);
  if (!turns.length) return;
  const { ledger = {} } = await chrome.storage.local.get('ledger');
  const cutoff = new Date(Date.now() - KEEP_MS).toISOString();
  for (const t of turns) ledger[t.key] = t; // idempotent by host|session|index
  for (const [k, t] of Object.entries(ledger)) if (t.at < cutoff) delete ledger[k];
  await chrome.storage.local.set({ ledger });
  await dropSeen(cutoff);
  const { settings = {} } = await chrome.storage.local.get('settings');
  if (settings.upload && settings.ingest_key && settings.ingest_key.startsWith('trk_')) upload(turns, settings).catch(() => {});
}

// Opt-in: send turns to the owner's Trckr ledger as accounting "estimated" (tokens are counted from
// the page text; the app reports no usage and hides any reasoning), so they never read as billed.
// Client "trckr-ext-est" stays for older Workers. Needs a key minted with trckr_ingest_key.
async function upload(turns, settings) {
  const rows = turns.filter((t) => t.model).map((t) => ({
    request_id: `ext:${t.key}`, lane: settings.lane || 'chrome-ext', session_id: t.session, client: 'trckr-ext-est',
    accounting: 'estimated', unknown: ['reasoning'],
    provider: t.provider, model: t.model, at: t.at, input_tokens: t.input_tokens, output_tokens: t.output_tokens,
    cache_read_tokens: t.cache_read_tokens, cache_write_5m_tokens: t.cache_write_5m_tokens, plan: settings.plan || null,
  }));
  if (!rows.length) return;
  await fetch(`${TRCKR}/v1/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.ingest_key}` },
    body: JSON.stringify(rows),
  });
}

if (typeof module === 'object' && module.exports) module.exports = { cleanRow };


// ---- Connect Trckr (owner account) --------------------------------------------------------
// Access token in session storage (memory only), refresh token in local storage, both revocable
// by Disconnect. Only ever sent to trckr.nougenai.com.
async function connect() {
  const redirectUri = chrome.identity.getRedirectURL('trckr');
  let { trckr_client } = await chrome.storage.local.get('trckr_client');
  if (!trckr_client || trckr_client.redirect !== redirectUri) {
    trckr_client = { id: await A.register(TRCKR, redirectUri, fetch), redirect: redirectUri };
    await chrome.storage.local.set({ trckr_client });
  }
  const { verifier, challenge } = await A.pkce();
  const state = crypto.randomUUID();
  const back = await chrome.identity.launchWebAuthFlow({ url: A.authorizeUrl(TRCKR, { clientId: trckr_client.id, redirectUri, challenge, state }), interactive: true });
  const code = A.parseCallback(back, state);
  const tok = await A.exchange(TRCKR, { code, verifier, redirectUri }, fetch);
  await chrome.storage.session.set({ trckr_access: tok.access_token, trckr_expires: tok.expires_at });
  await chrome.storage.local.set({ trckr_refresh: tok.refresh_token });
  return account(true);
}

async function accessToken() {
  const s = await chrome.storage.session.get(['trckr_access', 'trckr_expires']);
  if (s.trckr_access && s.trckr_expires > Date.now()) return s.trckr_access;
  const { trckr_refresh } = await chrome.storage.local.get('trckr_refresh');
  if (!trckr_refresh) return null;
  const tok = await A.refresh(TRCKR, trckr_refresh, fetch);
  await chrome.storage.session.set({ trckr_access: tok.access_token, trckr_expires: tok.expires_at });
  await chrome.storage.local.set({ trckr_refresh: tok.refresh_token });
  return tok.access_token;
}

async function account(force = false) {
  const { trckr_snapshot } = await chrome.storage.local.get('trckr_snapshot');
  if (!force && trckr_snapshot && Date.now() - Date.parse(trckr_snapshot.at) < 60000) return { connected: true, snapshot: trckr_snapshot };
  let token;
  try { token = await accessToken(); } catch (_) { token = null; }
  if (!token) return { connected: false };
  try {
    const snap = await A.snapshot(TRCKR, token, fetch);
    await chrome.storage.local.set({ trckr_snapshot: snap });
    return { connected: true, snapshot: snap };
  } catch (e) {
    if (e.code === 401) { await disconnect(); return { connected: false }; }
    return { connected: true, snapshot: trckr_snapshot || null, error: String(e.message || e).slice(0, 120) };
  }
}

async function disconnect() {
  await chrome.storage.session.remove(['trckr_access', 'trckr_expires']);
  await chrome.storage.local.remove(['trckr_refresh', 'trckr_snapshot', 'trckr_history_24h', 'trckr_history_7d', 'trckr_history_30d', 'trckr_history_1y']);
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'prices') return reply({ prices: await getPrices(!!msg.force) });
    if (msg.type === 'turns') { await addTurns(msg.turns || []); return reply({ ok: true }); }
    if (msg.type === 'ledger') {
      const { ledger = {} } = await chrome.storage.local.get('ledger');
      return reply({ turns: Object.values(ledger) });
    }
    if (msg.type === 'account') return reply(await account(!!msg.force));
    if (msg.type === 'connect') { try { return reply(await connect()); } catch (e) { return reply({ connected: false, error: String(e.message || e).slice(0, 120) }); } }
    if (msg.type === 'hookKey') {
      try {
        const token = await accessToken();
        if (!token) return reply({ error: 'Connect Trckr first.' });
        return reply(await A.hookKey(TRCKR, token, A.browserName(), fetch));
      } catch (e) { return reply({ error: String(e.message || e).slice(0, 120) }); }
    }
    if (msg.type === 'history') {
      try {
        const w = A.HISTORY_WINDOWS.includes(msg.window) ? msg.window : '24h';
        const keyName = `trckr_history_${w}`;
        const kept = (await chrome.storage.local.get(keyName))[keyName];
        if (!msg.force && kept && !kept.next_since && Date.now() - kept.read_at < 300000) return reply({ history: kept });
        const token = await accessToken();
        if (!token) return reply({ error: 'Connect Trckr first.' });
        const h = await A.history(TRCKR, token, w, fetch);
        await chrome.storage.local.set({ [keyName]: { ...h, read_at: Date.now() } });
        return reply({ history: h });
      } catch (e) { return reply({ error: String(e.message || e).slice(0, 120) }); }
    }
    if (msg.type === 'disconnect') { await disconnect(); return reply({ connected: false }); }
    if (msg.type === 'clear') { await chrome.storage.local.remove('ledger'); await dropSeen(); return reply({ ok: true }); }
    reply(null);
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => getPrices(true));
