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
  let turns = [];

  function cost(r) { return r.turns && r.unpriced_turns === r.turns ? 'unpriced' : P.fmtUsd(r.cost_usd); }

  function drawNow() {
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
