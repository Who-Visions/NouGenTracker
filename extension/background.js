// Service worker: Trckr price cache, the local turn ledger, and optional turn upload to Trckr.
importScripts('lib/pricing.js', 'lib/rollup.js');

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

async function addTurns(turns) {
  const { ledger = {} } = await chrome.storage.local.get('ledger');
  const cutoff = new Date(Date.now() - KEEP_MS).toISOString();
  for (const t of turns) ledger[t.key] = t; // idempotent by host|session|index
  for (const [k, t] of Object.entries(ledger)) if (t.at < cutoff) delete ledger[k];
  await chrome.storage.local.set({ ledger });
  const { settings = {} } = await chrome.storage.local.get('settings');
  if (settings.upload && settings.ingest_key && settings.ingest_key.startsWith('trk_')) upload(turns, settings).catch(() => {});
}

// Opt-in: send turns to the owner's Trckr ledger. Client "trckr-ext-est" keeps these estimated
// rows apart from metered ones. Needs a key minted with trckr_ingest_key.
async function upload(turns, settings) {
  const rows = turns.filter((t) => t.model).map((t) => ({
    request_id: `ext:${t.key}`, lane: settings.lane || 'chrome-ext', session_id: t.session, client: 'trckr-ext-est',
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

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'prices') return reply({ prices: await getPrices(!!msg.force) });
    if (msg.type === 'turns') { await addTurns(msg.turns || []); return reply({ ok: true }); }
    if (msg.type === 'ledger') {
      const { ledger = {} } = await chrome.storage.local.get('ledger');
      return reply({ turns: Object.values(ledger) });
    }
    if (msg.type === 'clear') { await chrome.storage.local.remove('ledger'); return reply({ ok: true }); }
    reply(null);
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => getPrices(true));
