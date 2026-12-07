// Content script: watches the chat, prices every turn with Trckr's live list, draws the overlay,
// and hands finished turns to the background ledger. Numbers only: no message text is ever
// stored or sent. Text is read in memory to count tokens, then dropped.
(() => {
  'use strict';
  const P = self.NouGenTrckrPricing;
  const S = self.NouGenTrckrSites;
  const adapter = S.adapterFor(location.hostname);
  if (!adapter) return;

  let prices = null;
  let settings = { overlay: true, ttl_minutes: 5, theme: 'trckr' };
  let session = null;
  let firstSeen = new Map(); // assistant index -> ISO time this tab first saw it complete
  let baseline = 0; // assistant replies already on the page when the session was opened
  let lastText = new Map();
  let sent = new Set();

  const send = (msg) => new Promise((res) => {
    try { chrome.runtime.sendMessage(msg, (r) => res(chrome.runtime.lastError ? null : r)); } catch (_) { res(null); }
  });

  // ---- overlay ---------------------------------------------------------------------------
  const host = document.createElement('div');
  host.id = 'nougen-trckr-overlay';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<style>
    :host{all:initial}
    .box{position:fixed;right:14px;bottom:86px;z-index:2147483646;font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
      background:var(--t-surface);color:var(--t-text);border:var(--t-outline) solid var(--t-border);border-radius:var(--t-radius);padding:8px 10px;min-width:210px;
      box-shadow:0 6px 24px rgba(0,0,0,.35);cursor:default;user-select:none}
    .row{display:flex;justify-content:space-between;gap:12px}
    .k{color:var(--t-muted)}.v{font-weight:600}.est{color:var(--t-accent);font-size:10px}
    .good{color:var(--t-good)}.bad{color:var(--t-bad)}.warn{color:var(--t-warn)}.gold{color:var(--t-accent)}
    .hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;font-weight:700;color:var(--t-accent)}
    .x{cursor:pointer;color:var(--t-muted);padding-left:8px}.min .body{display:none}
    .note{color:var(--t-muted);font-size:10px;margin-top:4px;max-width:240px}
  </style><div class="box" part="box"><div class="hd"><span>NouGen//Trckr</span><span class="x" title="Collapse">_</span></div>
  <div class="body"></div></div>`;
  const box = shadow.querySelector('.box');
  const body = shadow.querySelector('.body');
  shadow.querySelector('.x').addEventListener('click', () => box.classList.toggle('min'));

  const T = self.NouGenTrckrThemes;
  const applyTheme = () => box.setAttribute('style', T.cssVars(settings.theme));
  const pct = (r) => (r === null || r === undefined ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const row = (k, v, tone = '') => `<div class="row"><span class="k">${k}</span><span class="v ${tone}">${v}</span></div>`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function render(view) {
    if (!settings.overlay) { host.remove(); return; }
    if (!host.isConnected) document.documentElement.appendChild(host);
    const { label, resolved, sum } = view;
    const modelTxt = resolved ? esc(resolved.model.display || resolved.model.model) : label ? `${esc(label)} (unpriced)` : 'model not shown';
    const last = sum.last;
    applyTheme();
    // Turn cost against this session's average turn: above it reads red (spend up), else green.
    const avg = resolved && sum.turns.length ? sum.session_cost_usd / sum.turns.length : null;
    body.innerHTML = [
      row('model', modelTxt, 'gold'),
      row('turn', last ? P.fmtUsd(last.cost_usd) : 'n/a', T.spendTone(last && last.cost_usd, avg)),
      row('session', resolved ? P.fmtUsd(sum.session_cost_usd) : 'unpriced', 'gold'),
      row('cache (turn)', pct(last && last.cache_hit_rate), T.cacheTone(last && last.cache_hit_rate)),
      row('cache (session)', pct(sum.session_cache_rate), T.cacheTone(sum.session_cache_rate)),
      row('tokens', sum.tokens.toLocaleString('en-US')),
      `<div class="note"><span class="est">estimated</span> ${esc(adapter.app)} shows no usage, so tokens are measured from the text${
        resolved ? `; priced at ${esc(resolved.model.provider)} list rates${resolved.model.checked_at ? `, last checked ${esc(new Date(resolved.model.checked_at).toLocaleString())}` : ''}` : prices ? '; no Trckr price matches this model label' : '; Trckr prices not loaded yet'
      }.</div>`,
    ].join('');
  }

  // ---- scan ------------------------------------------------------------------------------
  async function loadSession(id) {
    session = id;
    const key = `seen:${location.hostname}:${id}`;
    const got = await chrome.storage.local.get(key);
    const rec = got[key];
    firstSeen = new Map(rec ? rec.times : []);
    baseline = rec ? rec.baseline : null;
    sent = new Set(rec ? rec.sent : []);
    lastText = new Map();
  }

  async function saveSession() {
    const key = `seen:${location.hostname}:${session}`;
    await chrome.storage.local.set({ [key]: { times: [...firstSeen], baseline, sent: [...sent], touched: new Date().toISOString() } });
  }

  async function scan() {
    const id = S.sessionId(adapter, location.pathname) || `new:${location.pathname}`;
    if (id !== session) {
      // A new chat gets its id only after the first reply: carry what this tab already saw.
      if (session && session.startsWith('new:') && !id.startsWith('new:')) { session = id; saveSession(); }
      else await loadSession(id);
    }
    const msgs = S.messages(document, adapter);
    const streaming = S.isStreaming(document, adapter);
    const bots = msgs.filter((m) => m.role === 'assistant');
    if (baseline === null) baseline = bots.length; // replies already here when first opened: history, not timed
    const now = new Date().toISOString();
    let changed = false;
    bots.forEach((m, i) => {
      const isLast = i === bots.length - 1;
      const stable = lastText.get(i) === m.text && !(isLast && streaming);
      lastText.set(i, m.text);
      if (!firstSeen.has(i) && (i < baseline || stable)) { firstSeen.set(i, i < baseline ? null : now); changed = true; }
    });

    let k = -1;
    const timed = msgs.map((m) => {
      if (m.role !== 'assistant') return { role: m.role, text: m.text };
      k++;
      return { role: 'assistant', text: m.text, at: firstSeen.get(k) || '1970-01-01T00:00:00.000Z' };
    });
    const label = S.modelLabel(document, adapter);
    const resolved = prices ? P.resolveModel(prices, label, adapter.provider) : null;
    const turns = P.buildTurns(timed, { ttl_minutes: settings.ttl_minutes, now });
    const sum = P.summarize(resolved && resolved.model, turns);
    render({ label, resolved, sum });

    // Live turns (finished while this tab watched) go to the ledger, once each.
    const fresh = [];
    sum.turns.forEach((t, i) => {
      if (i < baseline || !firstSeen.get(i) || sent.has(i)) return;
      sent.add(i);
      fresh.push({
        key: `${location.hostname}|${session}|${i}`, index: i, at: firstSeen.get(i), host: location.hostname, app: adapter.app,
        session: `${adapter.app}:${session}`, provider: adapter.provider, model_label: label ? label.replace(/[^\w .:+-]/g, '').slice(0, 40) : null, model: resolved ? resolved.model.model : null,
        input_tokens: t.input_tokens, cache_read_tokens: t.cache_read_tokens, cache_write_5m_tokens: t.cache_write_5m_tokens,
        cache_write_1h_tokens: 0, output_tokens: t.output_tokens, cost_nano: t.cost_nano, estimated: true,
        price_source: resolved ? resolved.model.source_url : null, price_read_at: resolved ? resolved.model.checked_at : null,
      });
    });
    if (fresh.length) { changed = true; send({ type: 'turns', turns: fresh }); }
    if (changed) saveSession();
  }

  let timer = null;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => scan().catch(() => {}), 900); };

  (async () => {
    const r = await send({ type: 'prices' });
    prices = r && r.prices;
    const s = await chrome.storage.local.get('settings');
    settings = { ...settings, ...(s.settings || {}) };
    new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    setInterval(schedule, 2000);
    schedule();
  })();

  chrome.storage.onChanged.addListener((ch) => { if (ch.settings) { settings = { ...settings, ...ch.settings.newValue }; schedule(); } });
})();
