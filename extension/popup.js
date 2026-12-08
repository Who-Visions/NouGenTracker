(() => {
  'use strict';
  const P = self.NouGenTrckrPricing;
  const R = self.NouGenTrckrRollup;
  const T = self.NouGenTrckrThemes;
  const applyTheme = (name) => document.documentElement.setAttribute('style', T.cssVars(name));
  applyTheme(T.DEFAULT);
  const $ = (id) => document.getElementById(id);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, res));
  const pct = (r) => (r === null || r === undefined ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // Today's sub-line: billed vs estimated (counted locally, with its range) vs shadow, or the turn count.
  const todaySplit = (d) => {
    const parts = [];
    if (d.estimated_cost_usd) parts.push(`${P.fmtUsd(d.billed_cost_usd || 0)} billed`, `${P.fmtUsd(d.estimated_cost_usd)} est. (${P.fmtUsd(d.estimated_low_usd || 0)} to ${P.fmtUsd(d.estimated_high_usd || 0)})`);
    else if (d.shadow_cost_usd) parts.push(`${P.fmtUsd(d.actual_cost_usd || 0)} billed`);
    if (d.shadow_cost_usd) parts.push(`${P.fmtUsd(d.shadow_cost_usd)} shadow`);
    return parts.length ? parts.join(', ') : `${(d.turns || 0).toLocaleString('en-US')} turns`;
  };
  let turns = [];

  const badge = { over: 'bad', warn: 'warn', ok: 'good', local: 'muted', free: 'muted', closed: '' };
  // Many budgets share a label, so every row also shows the end of its session id.
  const shortId = (id) => (String(id).length > 18 ? `…${String(id).slice(-12)}` : String(id));
  const budgetName = (b) => (b.label_derived ? esc(b.label) : b.label && b.label !== b.session_id
    ? `${esc(b.label)}<span class="sid">${esc(shortId(b.session_id))}</span>`
    : esc(shortId(b.session_id)));
  const more = (n, what) => (n > 0 ? `<div class="muted">+ ${n} more ${what}${n === 1 ? '' : 's'}</div>` : '');

  // Built vs burned: the latest few sessions, one short line each.
  const builtRow = (rows) => (rows && rows.length
    ? '<h2 style="margin-top:8px">Built vs burned</h2><table>' + rows.map((x) => `<tr><td title="${esc(x.session_id)}">${esc(x.line)}</td></tr>`).join('') + '</table>'
    : '');

  // History tabs: 24h comes with the account snapshot, the others load when picked.
  const A = self.NouGenTrckrAccount;
  let histWindow = '24h';
  const histTabs = () => '<div class="tabs" role="tablist">' + A.HISTORY_WINDOWS.map((w) => `<button role="tab" data-w="${w}" aria-selected="${w === histWindow}">${w}</button>`).join('') + '</div><div id="hist"></div>';
  function drawHistory(h, err) {
    const box = $('hist');
    if (!box) return;
    if (err) { box.innerHTML = `<div class="bad">${esc(err)}</div>`; return; }
    const v = A.historyView(h);
    if (!v) { box.innerHTML = '<div class="muted">Loading...</div>'; return; }
    const tone = (t) => (t.rate !== undefined ? T.cacheTone(t.rate) : t.tone || '');
    const rows = (list, f) => (list.length ? '<table>' + list.map(f).join('') + '</table>' : '');
    box.innerHTML = '<div class="tiles">' + v.tiles.map((t) => `<div class="tile"><span>${esc(t.label)}</span><b class="${tone(t)}">${esc(t.value)}</b>${t.sub ? `<span>${esc(t.sub)}</span>` : ''}</div>`).join('') + '</div>'
      + (v.breakdown.length ? '<table class="breakdown"><tr><td class="muted">Every number</td><td class="muted">Tokens</td><td class="muted">Dollars</td></tr>' + v.breakdown.map((r) => `<tr><td>${r.strong ? `<b>${esc(r.label)}</b>` : esc(r.label)}</td><td>${esc(r.tokens)}</td><td class="${r.tone || ''}">${esc(r.usd)}</td></tr>`).join('') + '</table>' : '')
      + rows(v.machines, (m) => `<tr><td>${esc(m.name)}</td><td class="gold">${esc(m.cost)}</td><td>${m.days} days</td><td class="${m.missing ? 'warn' : 'muted'}">${m.missing} missing</td></tr>`)
      + rows(v.models, (m) => `<tr><td>${esc(m.name)}</td><td class="gold">${esc(m.cost)}</td></tr>`)
      + v.small.map((x) => `<div class="small">${esc(x)}</div>`).join('');
  }
  async function pickWindow(w) {
    histWindow = w;
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.w === w));
    drawHistory(null);
    const r = await send({ type: 'history', window: w });
    if (histWindow === w) drawHistory(r && r.history, r && r.error);
  }

  function drawAccount(a) {
    $('acctErr').textContent = a && a.error ? a.error : '';
    if (!a || !a.connected || !a.snapshot) {
      if (a && a.connected === false) $('acctBody').innerHTML = '<button id="connect">Connect Trckr</button> <span class="muted">Works with any Google account. See what your AI burns, per turn, session and day.</span>';
      const c = $('connect'); if (c) c.addEventListener('click', connect);
      return;
    }
    const s = a.snapshot;
    const daysBack = s.week.days.slice().sort((x, y) => String(y.key).localeCompare(String(x.key)));
    const yesterday = daysBack[1] ? daysBack[1].cost_usd : null;
    $('acctAt').textContent = `read ${new Date(s.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    const bud = s.budgets.length ? '<table>' + s.budgets.map((b) => `<tr><td title="${esc(b.session_id)}">${budgetName(b)}</td><td class="${badge[b.state] || ''}">${esc(b.state)}</td><td>${P.fmtUsd(b.spent_usd)} / ${P.fmtUsd(b.cap_usd)}</td><td class="${badge[b.state] || ''}">${b.state === 'local' || b.state === 'free' ? 'no stop' : b.pct + '%'}</td></tr>`).join('') + '</table>' + more((s.budget_count || s.budgets.length) - s.budgets.length, 'budget') : '<div class="muted">No open budgets.</div>';
    const models = s.today.models.length ? '<table>' + s.today.models.map((m) => `<tr><td>${esc(m.key)}</td><td class="gold">${P.fmtUsd(m.cost_usd)}</td><td>${m.turns} turns</td><td class="${T.cacheTone(m.cache_hit_rate)}">${pct(m.cache_hit_rate)}</td></tr>`).join('') + '</table>' + more(s.today.more_models, 'model') : '';
    $('acctBody').innerHTML = `<div class="tiles">
      <div class="tile"><span>Today (Eastern)</span><b class="${T.spendTone(s.today.cost_usd, yesterday) || 'gold'}">${P.fmtUsd(s.today.cost_usd || 0)}</b><span>${todaySplit(s.today)}</span></div>
      <div class="tile"><span>Cache rate today</span><b class="${T.cacheTone(s.today.cache_rate)}">${pct(s.today.cache_rate)}</b><span>saved ${P.fmtUsd(s.today.saved || 0)}</span></div>
      <div class="tile"><span>Last 7 days</span><b class="gold">${P.fmtUsd(s.week.cost_usd || 0)}</b><span>cache ${pct(s.week.cache_rate)}</span></div>
    </div>${histTabs()}${models}${builtRow(s.built_burned)}<h2 style="margin-top:8px">Budgets${s.budgets_over ? ` <span class="bad">${s.budgets_over} over</span>` : ''}</h2>${bud}
    <div style="margin-top:6px"><button id="refreshAcct">Refresh</button> <button id="hookKey" title="A key for your own agents and scripts to send their turns to Trckr">Get a hook key</button> <button id="disconnect">Disconnect</button></div><div id="keyOut"></div>`;
    $('refreshAcct').addEventListener('click', async () => drawAccount(await send({ type: 'account', force: true })));
    $('disconnect').addEventListener('click', async () => drawAccount(await send({ type: 'disconnect' })));
    $('hookKey').addEventListener('click', getHookKey);
    for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => pickWindow(b.dataset.w));
    const kept = s.history && s.history[histWindow];
    if (kept) drawHistory(kept); else pickWindow(histWindow);
  }

  // Mint a hook key, show it once with a copy button, and keep it in Settings for Sync.
  async function getHookKey() {
    const btn = $('hookKey');
    btn.disabled = true;
    const r = await send({ type: 'hookKey' });
    btn.disabled = false;
    if (!r || r.error || !r.key) { $('acctErr').textContent = (r && r.error) || 'Could not get a key.'; return; }
    $('acctErr').textContent = '';
    $('keyOut').innerHTML = `<div class="keybox"><b>Your hook key</b> <span class="muted">(shown once, copy it now)</span><code id="keyText">${esc(r.key)}</code><button id="copyKey">Copy</button> <span class="muted" id="keyNote">Also saved in Settings below.</span></div>`;
    $('copyKey').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(r.key); $('copyKey').textContent = 'Copied'; } catch (_) { $('keyNote').textContent = 'Select the key and copy it by hand.'; }
    });
    $('key').value = r.key;
    await save();
  }

  async function connect() {
    // The identity permission is optional: asked for only here, from this click.
    let granted = false;
    try { granted = await chrome.permissions.request({ permissions: ['identity'] }); } catch (e) { granted = false; }
    if (!granted) { $('acctErr').textContent = 'Chrome did not grant sign-in permission.'; return; }
    $('acctErr').textContent = '';
    drawAccount(await send({ type: 'connect' }));
  }

  function cost(r) { return r.turns && r.unpriced_turns === r.turns ? 'unpriced' : P.fmtUsd(r.cost_usd); }

  function drawNow() {
    if (!turns.length) {
      $('now').innerHTML = '<tr><td class="muted" style="white-space:normal;max-width:none">Nothing counted yet. Reload a Claude, ChatGPT or Gemini tab and send a message.</td></tr>';
      return;
    }
    const cur = R.current(turns, new Date().toISOString(), tz);
    $('now').innerHTML = '<tr><th></th><th>cost</th><th>tokens</th><th>cache</th><th>turns</th></tr>' + R.PERIODS.map((p) => {
      const r = cur[p];
      return `<tr><td>this ${p}</td><td class="gold">${cost(r)}</td><td>${r.tokens.toLocaleString('en-US')}</td><td class="${T.cacheTone(r.cache_rate)}">${pct(r.cache_rate)}</td><td>${r.turns}</td></tr>`;
    }).join('');
  }

  function drawRoll() {
    const period = $('period').value;
    const rows = R.rollup(turns, period, tz).slice(0, 25);
    const name = (r) => {
      if (period !== 'turn') return r.key;
      const [at, s] = r.key.split('|');
      return `${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ${s.split(':')[0]}`;
    };
    $('roll').innerHTML = '<tr><th></th><th>cost</th><th>tokens</th><th>cache</th><th>turns</th></tr>' + (rows.length
      ? rows.map((r, i) => `<tr><td title="${esc(r.key)}">${esc(name(r))}</td><td class="${period === 'session' || period === 'turn' ? '' : T.spendTone(r.cost_usd, rows[i + 1] ? rows[i + 1].cost_usd : null)}">${cost(r)}</td><td>${r.tokens.toLocaleString('en-US')}</td><td class="${T.cacheTone(r.cache_rate)}">${pct(r.cache_rate)}</td><td>${r.turns}</td></tr>`).join('')
      : '<tr><td class="muted" colspan="5">No turns yet. Open Claude, ChatGPT or Gemini and chat.</td></tr>');
  }

  async function load() {
    send({ type: 'account' }).then(drawAccount);
    const r = await send({ type: 'ledger' });
    turns = (r && r.turns) || [];
    drawNow();
    drawRoll();
    const { settings = {}, prices } = await chrome.storage.local.get(['settings', 'prices']);
    $('theme').innerHTML = Object.entries(T.THEMES).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join('');
    $('theme').value = T.THEMES[settings.theme] ? settings.theme : T.DEFAULT;
    applyTheme($('theme').value);
    $('overlay').checked = settings.overlay !== false;
    $('ttl').value = settings.ttl_minutes || 5;
    $('upload').checked = !!settings.upload;
    $('key').value = settings.ingest_key || '';
    const n = prices ? P.flatten(prices.body).length : 0;
    $('priceInfo').textContent = prices ? `${n} models priced by Trckr, read ${new Date(prices.read_at).toLocaleString([], { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric', timeZoneName: 'short' })}.` : 'Prices not loaded yet.';
  }

  async function save() {
    const { settings = {} } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, theme: $('theme').value, overlay: $('overlay').checked, ttl_minutes: Math.max(1, Math.min(120, +$('ttl').value || 5)), upload: $('upload').checked, ingest_key: $('key').value.trim() } });
  }

  function csv() {
    const head = ['at', 'app', 'session', 'model', 'input_tokens', 'cache_read_tokens', 'cache_write_5m_tokens', 'output_tokens', 'cost_usd', 'estimated'];
    const lines = [head.join(',')].concat(turns.slice().sort((a, b) => a.at.localeCompare(b.at)).map((t) =>
      [t.at, t.app, t.session, t.model || t.model_label || '', t.input_tokens, t.cache_read_tokens, t.cache_write_5m_tokens, t.output_tokens, t.cost_nano == null ? '' : Number(t.cost_nano) / 1e9, t.estimated].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `nougen-trckr-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  }

  $('period').addEventListener('change', drawRoll);
  $('theme').addEventListener('change', () => applyTheme($('theme').value));
  ['theme', 'overlay', 'ttl', 'upload', 'key'].forEach((id) => $(id).addEventListener('change', save));
  $('refresh').addEventListener('click', async () => { await send({ type: 'prices', force: true }); load(); });
  $('csv').addEventListener('click', csv);
  $('clear').addEventListener('click', async () => { await send({ type: 'clear' }); load(); });
  load();
})();
