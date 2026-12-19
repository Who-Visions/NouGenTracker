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
  let overlayPos = null; // { left, top } in px, persisted in chrome.storage.local
  let ghostMode = false; // translucent resting HUD, full opacity on hover
  let minimized = false; // compact live telemetry pill mode
  let dismissed = false; // closed for this tab via × button or Alt+Shift+H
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
      background:var(--t-surface);color:var(--t-text);border:var(--t-outline) solid var(--t-border);border-radius:var(--t-radius);padding:8px 10px;min-width:220px;
      box-shadow:0 8px 28px rgba(0,0,0,.42);cursor:default;user-select:none;transition:opacity 140ms ease,box-shadow 140ms ease}
    .box.ghost{opacity:.38}.box.ghost:hover,.box.dragging{opacity:1}
    .box.min{min-width:0;padding:5px 9px}
    .row{display:flex;justify-content:space-between;align-items:center;gap:12px}
    .k{color:var(--t-muted)}.v{font-weight:600}.est{color:var(--t-accent);font-size:10px}
    .good{color:var(--t-good)}.bad{color:var(--t-bad)}.warn{color:var(--t-warn)}.gold{color:var(--t-accent)}
    .hd{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;font-weight:700;color:var(--t-accent);cursor:grab;touch-action:none}
    .box.min .hd{margin-bottom:0}
    .hd:active{cursor:grabbing}
    .brand{display:flex;align-items:center;gap:6px;white-space:nowrap}
    .pill-stat{display:none;font-size:11px;font-weight:600;color:var(--t-text)}
    .box.min .pill-stat{display:inline}
    .btns{display:flex;align-items:center;gap:4px}
    .btn{background:none;border:none;font:inherit;cursor:pointer;color:var(--t-muted);padding:0 3px;line-height:1}
    .btn:hover,.btn.on{color:var(--t-accent)}
    .min .body{display:none}
    .bar-wrap{height:4px;border-radius:2px;background:var(--t-border);overflow:hidden;margin:4px 0 5px}
    .bar-fill{height:100%;background:var(--t-good);transition:width 180ms ease}
    .bar-fill.bad{background:var(--t-bad)}.bar-fill.warn{background:var(--t-warn)}
    .spark{display:block;width:100%;height:22px;margin:4px 0 2px}
    .note{color:var(--t-muted);font-size:10px;margin-top:4px;max-width:240px}
  </style><div class="box" part="box"><div class="hd" title="Drag to move (snaps to edges) · Double-click to reset · Alt+Shift+H toggle"><span class="brand"><span>NouGen//Trckr</span><span class="pill-stat"></span></span><span class="btns"><button type="button" class="btn ghost-btn" title="Ghost mode (translucent until hover)">◐</button><button type="button" class="btn min-btn" title="Compact pill">_</button><button type="button" class="btn close-btn" title="Hide on this tab (Alt+Shift+H to restore)">×</button></span></div>
  <div class="body"></div></div>`;
  const box = shadow.querySelector('.box');
  const hd = shadow.querySelector('.hd');
  const body = shadow.querySelector('.body');
  const pillStat = shadow.querySelector('.pill-stat');
  const ghostBtn = shadow.querySelector('.ghost-btn');
  const minBtn = shadow.querySelector('.min-btn');
  const closeBtn = shadow.querySelector('.close-btn');

  const clampPos = (left, top, snap = false) => {
    const r = box.getBoundingClientRect();
    const w = r.width || 220;
    const h = r.height || 40;
    const margin = 12;
    const maxL = Math.max(margin, window.innerWidth - w - margin);
    const maxT = Math.max(margin, window.innerHeight - h - margin);
    let l = Math.min(Math.max(margin, left), maxL);
    let t = Math.min(Math.max(margin, top), maxT);
    if (snap) {
      if (l - margin <= 20) l = margin;
      else if (maxL - l <= 20) l = maxL;
      if (t - margin <= 20) t = margin;
      else if (maxT - t <= 20) t = maxT;
    }
    return { left: Math.round(l), top: Math.round(t) };
  };

  const applyPosition = () => {
    if (!overlayPos) {
      box.style.left = '';
      box.style.top = '';
      box.style.right = '14px';
      box.style.bottom = '86px';
      return;
    }
    const p = clampPos(overlayPos.left, overlayPos.top);
    overlayPos = p;
    box.style.left = `${p.left}px`;
    box.style.top = `${p.top}px`;
    box.style.right = 'auto';
    box.style.bottom = 'auto';
  };

  const applyModes = () => {
    box.classList.toggle('ghost', ghostMode);
    ghostBtn.classList.toggle('on', ghostMode);
    box.classList.toggle('min', minimized);
    minBtn.textContent = minimized ? '+' : '_';
    minBtn.title = minimized ? 'Expand HUD' : 'Compact pill';
  };

  ghostBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    ghostMode = !ghostMode;
    applyModes();
    try { chrome.storage.local.set({ overlay_ghost: ghostMode }); } catch (_) {}
  });

  minBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    minimized = !minimized;
    applyModes();
    applyPosition();
    try { chrome.storage.local.set({ overlay_min: minimized }); } catch (_) {}
  });

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dismissed = true;
    host.remove();
  });

  hd.addEventListener('dblclick', (e) => {
    if (e.target.closest('.btn')) return;
    overlayPos = null;
    applyPosition();
    try { chrome.storage.local.remove('overlay_pos'); } catch (_) {}
  });

  let drag = null;
  hd.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.btn')) return;
    const r = box.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId };
    box.classList.add('dragging');
    try { hd.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });

  hd.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    overlayPos = clampPos(e.clientX - drag.dx, e.clientY - drag.dy, false);
    applyPosition();
  });

  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    box.classList.remove('dragging');
    try { hd.releasePointerCapture(e.pointerId); } catch (_) {}
    if (overlayPos) {
      overlayPos = clampPos(overlayPos.left, overlayPos.top, true);
      applyPosition();
      try { chrome.storage.local.set({ overlay_pos: overlayPos }); } catch (_) {}
    }
  };
  hd.addEventListener('pointerup', endDrag);
  hd.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', () => { if (overlayPos && host.isConnected) applyPosition(); });
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyH') {
      e.preventDefault();
      dismissed = !dismissed;
      if (dismissed) host.remove();
      else schedule();
    }
  });

  const T = self.NouGenTrckrThemes;
  const applyTheme = () => {
    box.setAttribute('style', T.cssVars(settings.theme));
    applyModes();
    applyPosition();
  };
  const pct = (r) => (r === null || r === undefined ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const row = (k, v, tone = '') => `<div class="row"><span class="k">${k}</span><span class="v ${tone}">${v}</span></div>`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const sparklineSvg = (turns) => {
    const recent = (turns || []).slice(-12).map((t) => Number(t.cost_usd || 0));
    if (recent.length < 2) return '';
    const max = Math.max(...recent, 1e-6);
    const w = 200, h = 20, pad = 2;
    const pts = recent.map((v, i) => {
      const x = pad + (i * (w - pad * 2)) / (recent.length - 1);
      const y = h - pad - (v / max) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline fill="none" stroke="var(--t-accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
  };

  function render(view) {
    if (!settings.overlay || dismissed) { host.remove(); return; }
    if (!host.isConnected) document.documentElement.appendChild(host);
    const { label, resolved, sum } = view;
    const modelTxt = resolved ? esc(resolved.model.display || resolved.model.model) : label ? `${esc(label)} (unpriced)` : 'model not shown';
    const last = sum.last;
    applyTheme();
    const sessionTxt = resolved ? P.fmtUsd(sum.session_cost_usd) : 'unpriced';
    const cachePct = sum.session_cache_rate === null || sum.session_cache_rate === undefined
      ? null
      : Math.max(0, Math.min(100, sum.session_cache_rate * 100));
    const cacheTone = T.cacheTone(sum.session_cache_rate);
    pillStat.textContent = `· ${sessionTxt}${cachePct !== null ? ` · ${cachePct.toFixed(0)}%` : ''}`;

    // Turn cost against this session's average turn: above it reads red (spend up), else green.
    const avg = resolved && sum.turns.length ? sum.session_cost_usd / sum.turns.length : null;
    body.innerHTML = [
      row('model', modelTxt, 'gold'),
      row('turn', last ? P.fmtUsd(last.cost_usd) : 'n/a', T.spendTone(last && last.cost_usd, avg)),
      row('session', sessionTxt, 'gold'),
      row('cache (turn)', pct(last && last.cache_hit_rate), T.cacheTone(last && last.cache_hit_rate)),
      row('cache (session)', pct(sum.session_cache_rate), cacheTone),
      cachePct !== null ? `<div class="bar-wrap" title="Session cache hit rate"><div class="bar-fill ${cacheTone}" style="width:${cachePct.toFixed(1)}%"></div></div>` : '',
      row('tokens', `${sum.tokens.toLocaleString('en-US')} (${sum.turns.length}t)`),
      sparklineSvg(sum.turns),
      `<div class="note"><span class="est">estimated</span> ${esc(adapter.app)} shows no usage, so tokens are measured from the text${
        resolved ? `; priced at ${esc(resolved.model.provider)} list rates read ${esc(new Date(resolved.model.fetched_at || Date.now()).toLocaleString())}` : prices ? '; no Trckr price matches this model label' : '; Trckr prices not loaded yet'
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
        price_source: resolved ? resolved.model.source_url : null, price_read_at: resolved ? resolved.model.fetched_at : null,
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
    const s = await chrome.storage.local.get(['settings', 'overlay_pos', 'overlay_ghost', 'overlay_min']);
    settings = { ...settings, ...(s.settings || {}) };
    if (s.overlay_pos && typeof s.overlay_pos.left === 'number' && typeof s.overlay_pos.top === 'number') {
      overlayPos = s.overlay_pos;
    }
    ghostMode = Boolean(s.overlay_ghost);
    minimized = Boolean(s.overlay_min);
    new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    setInterval(schedule, 2000);
    schedule();
  })();

  chrome.storage.onChanged.addListener((ch) => {
    if (ch.settings) {
      settings = { ...settings, ...ch.settings.newValue };
      if (settings.overlay) dismissed = false;
      schedule();
    }
    if (ch.overlay_pos) {
      overlayPos = ch.overlay_pos.newValue || null;
      if (host.isConnected) applyPosition();
    }
    if (ch.overlay_ghost) {
      ghostMode = Boolean(ch.overlay_ghost.newValue);
      applyModes();
    }
    if (ch.overlay_min) {
      minimized = Boolean(ch.overlay_min.newValue);
      applyModes();
      if (host.isConnected) applyPosition();
    }
  });
})();
