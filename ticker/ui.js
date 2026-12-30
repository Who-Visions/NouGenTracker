'use strict';
const $ = (id) => document.getElementById(id);
const short = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const money = (n) => '$' + n.toFixed(n < 10 ? 3 : 2);
const pad = (n) => String(n).padStart(2, '0');

// spend colour: green, yellow from `warn` dollars, red from `hot`
const heat = (usd, warn, hot) => (usd >= hot ? 'hot' : usd >= warn ? 'warn' : '');

let base = 0;
let at = 0;
let running = false;
let view;
let shownWhy = '';
// unknown until the first look, so old events don't pulse
const beats = { sharded: { last: null, rgb: '168,85,247', label: '◆ sharding' }, relayed: { last: null, rgb: '255,77,77', label: '▲ relaying' } };
let beat = { label: '', until: 0 };
const rows = new Map(); // one fixed line per model; only its numbers change

function modelRow(name) {
  let row = rows.get(name);
  if (row) return row;
  const el = document.createElement('div');
  el.className = 'model';
  const [n, tok, usd] = ['b', 'span', 'i'].map((t) => el.appendChild(document.createElement(t)));
  n.textContent = name;
  $('models').append(el);
  flash(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 420);
  row = { el, tok, usd, shown: 0, target: 0 };
  rows.set(name, row);
  return row;
}

const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const total = { shown: 0, target: 0 };
const dollars = { usd: { shown: 0, target: 0 }, saved: { shown: 0, target: 0 } };

// one-shot flashes, layered over whatever loop the element is already running
const EASE = 'cubic-bezier(.2,.8,.2,1)';
function flash(el, frames, ms = 900) {
  if (!still) el.animate(frames, { duration: ms, easing: EASE });
}
const rowFlash = [{ background: 'rgba(85,226,154,.5)', boxShadow: '0 0 12px rgba(85,226,154,.8)' }, { background: 'transparent', boxShadow: 'none' }];
const pop = [{ transform: 'scale(1)' }, { transform: 'scale(1.14)', textShadow: '0 0 18px currentColor', offset: 0.35 }, { transform: 'scale(1)' }];
const burst = [{ boxShadow: '0 0 0 0 rgba(85,226,154,.95)', background: '#1d5a3a' }, { boxShadow: '0 0 0 10px rgba(85,226,154,0)', background: '#0f2a1d' }];

// hard beats on the title and the window edge: gold when the ticker moved, purple when its session shards, red when it relays
function pulse(rgb = '245,196,81') {
  if (still) return;
  const c = `rgb(${rgb})`;
  const beats = { duration: 700, iterations: 4, easing: 'ease-out' };
  $('pick').animate([
    { background: c, borderColor: c, color: '#0b0e11', boxShadow: `0 0 0 0 rgba(${rgb},1), 0 0 20px 4px rgba(${rgb},1)` },
    { background: '#1a2027', borderColor: c, color: c, boxShadow: `0 0 0 12px rgba(${rgb},0), 0 0 0 0 rgba(${rgb},0)` },
  ], beats);
  $('pulse').animate([
    { opacity: 1, boxShadow: `inset 0 0 0 3px ${c}, inset 0 0 34px 8px rgba(${rgb},.85)` },
    { opacity: 0, boxShadow: `inset 0 0 0 1px ${c}, inset 0 0 6px 0 rgba(${rgb},.2)` },
  ], beats);
}

const ease = (c, unit) => {
  const gap = c.target - c.shown;
  c.shown = still || Math.abs(gap) <= unit ? c.target : c.shown + gap * 0.2;
};

function paintDollars() {
  const { usd, saved } = dollars;
  ease(usd, 0.005);
  ease(saved, 0.005);
  $('usd').textContent = money(usd.shown) + (usd.plus || '');
  $('saved').textContent = money(saved.shown);
  $('nocache').textContent = `${money(usd.shown)} instead of ${money(usd.shown + saved.shown)} at list price`;
  for (const r of rows.values()) {
    if (!r.cost) continue;
    ease(r.cost, 0.0005);
    r.usd.textContent = r.cost.text ?? r.cost.pre + money(r.cost.shown) + r.cost.post;
  }
}

// ease each counter toward its latest total so the tokens visibly climb
function paintTokens() {
  paintDollars();
  if (total.shown !== total.target) {
    const gap = total.target - total.shown;
    total.shown = still || Math.abs(gap) <= 1 ? total.target : total.shown + Math.sign(gap) * Math.ceil(Math.abs(gap) * 0.08);
    $('count').textContent = total.shown.toLocaleString('en-US');
  }
  for (const r of rows.values()) {
    if (r.shown === r.target) continue;
    const step = Math.ceil(Math.abs(r.target - r.shown) * 0.2);
    r.shown = still ? r.target : r.shown + (r.target > r.shown ? step : -step);
    r.tok.textContent = r.shown.toLocaleString('en-US') + r.unit;
  }
}

function paintClock() {
  const ms = base + (running ? performance.now() - at : 0);
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  $('clock').textContent = (h ? h + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60) + '.' + Math.floor((ms % 1000) / 100);
}

async function refresh() {
  const d = await window.ticker.snapshot();
  if (d.view !== view) { // switched sessions: start the counters over, with no false flashes
    view = d.view;
    for (const b of Object.values(beats)) b.last = null;
    for (const r of rows.values()) r.el.remove();
    rows.clear();
    dollars.usd.target = dollars.saved.target = 0;
    total.shown = total.target = 0;
  }
  base = d.elapsed;
  at = performance.now();
  running = d.running;
  $('clock').className = running ? '' : 'paused';
  $('dot').className = running ? '' : 'off';
  document.body.classList.toggle('live', running);
  $('toggle').textContent = running ? 'Pause' : 'Go';
  if (dollars.usd.target && d.race.usd > dollars.usd.target) flash($('usd'), pop, 500);
  if (dollars.saved.target && d.race.saved - dollars.saved.target >= 0.01) flash($('cache'), burst);
  if (total.target && d.race.tokens > total.target) flash($('total').firstElementChild, pop, 500);
  total.target = d.race.tokens;
  dollars.usd.target = d.race.usd;
  dollars.usd.plus = d.race.unpriced ? '+' : '';
  dollars.saved.target = d.race.saved;
  $('usd').className = heat(d.race.usd, 10, 25);
  $('tokens').textContent = `${short(d.race.tokens)} tok · ${d.race.turns} calls · ${d.race.prompt ? Math.round((100 * d.race.cacheRead) / d.race.prompt) : 0}% cache`;
  $('rate').textContent = `${short(d.race.perMin)}/min`;
  $('pick').disabled = !d.main;
  if (d.why && !shownWhy) pulse();
  shownWhy = d.why;
  for (const [name, b] of Object.entries(beats)) {
    if (b.last !== null && d[name] > b.last) {
      beat = { label: b.label, until: performance.now() + 3000 };
      pulse(b.rgb);
    }
    b.last = d[name];
  }
  $('pick').textContent = performance.now() < beat.until ? beat.label : d.why ? `→ ${d.why}` : d.view ? `TRCKR · ${d.view}` : 'TRCKR · ALL SESSIONS';
  $('toggle').hidden = $('reset').hidden = !!d.view; // a session runs from its own start time
  $('today').textContent = d.today ? `today ${money(d.today.usd)} · ${short(d.today.tokens)}` : d.running ? 'live' : 'finished';
  $('prices').textContent = `prices ${d.priceState} · list`;
  const seen = new Set();
  for (const m of d.race.models) {
    const r = modelRow(m.model);
    seen.add(m.model);
    r.unit = m.images ? ' img' : ' tok';
    const next = m.images || m.tokens;
    if (r.target && next > r.target) {
      flash(r.el, rowFlash);
      r.el.classList.add('busy'); // stays lit while this model keeps working
      clearTimeout(r.idle);
      r.idle = setTimeout(() => r.el.classList.remove('busy'), 8000);
    }
    r.target = next;
    r.cost = {
      shown: r.cost?.shown ?? 0,
      target: m.usd,
      pre: m.approx ? '~' : '',
      post: m.unpriced ? '+' : '',
      text: m.unpriced && !m.usd ? 'unpriced' : undefined,
    };
    r.usd.className = heat(m.usd, 1, 5);
  }
  for (const [name, r] of rows) if (!seen.has(name)) { r.el.remove(); rows.delete(name); }
}

$('toggle').onclick = () => window.ticker.toggle().then(refresh);
$('reset').onclick = () => window.ticker.reset().then(refresh);
function openMenu(open) {
  $('menu').hidden = !open;
  $('pick').setAttribute('aria-expanded', String(open));
}
function option(o) {
  const b = document.createElement('button');
  b.setAttribute('role', 'option');
  b.setAttribute('aria-selected', String(o.selected));
  const [dot, label, meta] = ['i', 'span', 'small'].map((t) => b.appendChild(document.createElement(t)));
  if (o.live !== undefined) dot.className = o.live ? 'on' : 'quiet';
  label.textContent = o.label;
  meta.textContent = o.selected ? '✓' : o.age || '';
  b.onclick = () => { openMenu(false); window.ticker.pick(o.key).then(refresh); };
  return b;
}
$('pick').onclick = async () => {
  if (!$('menu').hidden) return openMenu(false);
  const groups = await window.ticker.streams();
  $('menu').replaceChildren(...groups.flatMap((g) => {
    const head = g.title ? [Object.assign(document.createElement('h4'), { textContent: g.title })] : [];
    return [...head, ...g.options.map(option)];
  }));
  openMenu(true);
};
addEventListener('keydown', (e) => { if (e.key === 'Escape') openMenu(false); });
addEventListener('blur', () => openMenu(false));
function fold(min) {
  document.body.classList.toggle('min', min);
  $('collapse').textContent = min ? '▸' : '▾';
  $('collapse').setAttribute('aria-label', min ? 'Expand' : 'Collapse');
}
const fit = () => window.ticker.fit(document.body.getBoundingClientRect().height, document.body.classList.contains('min'));
$('collapse').onclick = () => {
  const min = !document.body.classList.contains('min');
  window.ticker.choose(min).then(() => fold(min));
};
window.ticker.onCollapse(fold);
$('minimize').onclick = () => window.ticker.minimize();
// rows may have changed while minimized
document.addEventListener('visibilitychange', () => { if (!document.hidden) fit(); });
$('close').onclick = () => window.ticker.close();
new ResizeObserver(fit).observe(document.body);
setInterval(paintClock, 100);
setInterval(paintTokens, 50);
setInterval(refresh, 1000);
refresh();
