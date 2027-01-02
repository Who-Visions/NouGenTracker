'use strict';
const { app, BrowserWindow, ipcMain, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Meter, elapsed } = require('./meter.js');
const { assign, focus } = require('./auto.js');
const { activity, events } = require('./follow.js');
const { fold } = require('./stack.js');
const { sessions, describe, withChildren, viewFor } = require('./use.js');
const { choices, pick } = require('./picker.js');
const { feed } = require('./feeds.js');

const PRICES_URL = 'https://trckr.nougenai.com/v1/prices';
const W = 340;
const H = 356;

if (!app.requestSingleInstanceLock()) app.quit();

const agyRoots = ['antigravity-cli', 'antigravity', 'antigravity-ide'].map((d) => path.join(os.homedir(), '.gemini', d, 'brain'));
const meter = new Meter([path.join(os.homedir(), '.claude', 'projects'), path.join(__dirname, 'mirror')], agyRoots);
let segments;
const local = ['.claude', '.gemini']; // the everything view leaves mirrored machines out
let priceState = 'loading';

const raceFile = () => path.join(app.getPath('userData'), 'race.json');
// view.json says what each ticker shows (node use.js): one view, or a list with one per window.
// A view is { name, since, ids } or { auto: true }. No file: one ticker for everything here. Reread every tick.
const viewFile = path.join(__dirname, 'view.json');
const readViews = () => { try { const v = [].concat(JSON.parse(fs.readFileSync(viewFile, 'utf8'))); return v.length ? v : [null]; } catch { return [null]; } };
let held = []; // session id per window, for the self-switching ones
let files = []; // session logs written in the last day, to watch for shard saves
let switched = { why: '', at: 0 }; // why the main ticker last moved on its own
const described = new Map();
function describeOnce(s) {
  let d = described.get(s.id);
  if (!d?.start) { d = describe(s); described.set(s.id, d); }
  return d;
}
function autoViews(views) {
  if (!views.some((v) => v && v.auto)) return views;
  const list = sessions().filter((s) => s.app !== 'agy' || describeOnce(s).title !== '(untitled)').map((s) => activity(s));
  const taken = views.flatMap((v) => v?.ids || []);
  const slots = views.flatMap((v, i) => (v?.auto ? [i] : []));
  const full = (id) => list.find((s) => s.id === id);
  const pinned = list.filter((s) => taken.some((t) => s.id.startsWith(t))).map((s) => s.id);
  const now = Date.now();
  const picked = assign(slots.map((i) => held[i] || null), list, now, pinned);
  if (slots[0] === 0 && held[0] && picked[0] !== held[0]) switched = { why: picked[0] === focus(list, now, pinned)?.id ? 'you typed here' : 'newest activity', at: now };
  return views.map((v, i) => {
    if (!v?.auto) return v;
    const id = (held[i] = picked[slots.indexOf(i)]);
    if (!id) return v;
    const d = describeOnce(full(id));
    return { name: d.title.slice(0, 26), since: d.start, ids: withChildren(full(id), list).map((s) => s.id) };
  });
}
let shown = [null];
const refreshViews = () => {
  try {
    shown = autoViews(readViews());
    files = sessions().filter((s) => s.app !== 'agy' && Date.now() - s.mtime < 24 * 3600 * 1000);
  } catch (e) { console.error(e.message); }
};
// newest shard save and relay among the sessions a ticker shows (no view: this PC's)
function lastEvents(view) {
  const mine = files.filter((s) => (view ? (view.ids || []).some((id) => s.id.startsWith(id)) : s.app === 'claude'));
  return mine.map((s) => events(s.file)).reduce((a, b) => ({ sharded: Math.max(a.sharded, b.sharded), relayed: Math.max(a.relayed, b.relayed) }), { sharded: 0, relayed: 0 });
}
const midnight = () => new Date().setHours(0, 0, 0, 0);
const save = () => fs.writeFileSync(raceFile(), JSON.stringify(segments));

async function loadPrices() {
  try {
    const res = await fetch(PRICES_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(String(res.status));
    meter.setPrices(await res.json());
    priceState = 'live';
  } catch {
    priceState = meter.prices ? 'stale' : 'offline';
  }
}

function snapshot(index) {
  const now = Date.now();
  const since = Math.min(midnight(), segments[0][0]);
  const view = shown[index] ?? null;
  if (view?.auto) return { view: 'waiting for a session', running: false, elapsed: 0, race: meter.totals([], now), priceState };
  if (view) {
    const start = Date.parse(view.since) || 0;
    meter.scan(start);
    const race = meter.totals([[start, null]], now, view.ids);
    const live = now - race.last < 10 * 60 * 1000; // a finished session's clock stops at its last reply
    return { view: view.name, running: live, elapsed: Math.max(0, (live ? now : race.last || start) - start), race, priceState };
  }
  meter.scan(since);
  return {
    running: segments[segments.length - 1][1] === null,
    elapsed: elapsed(segments, now),
    race: meter.totals(segments, now, local),
    today: meter.totals([[midnight(), null]], now, local),
    priceState,
  };
}

app.whenReady().then(async () => {
  try { segments = JSON.parse(fs.readFileSync(raceFile(), 'utf8')); } catch {}
  if (!Array.isArray(segments) || !segments.length) segments = [[Date.now(), null]];

  const area = screen.getPrimaryDisplay().workArea;
  const wins = [];
  const indexOf = (e) => wins.indexOf(BrowserWindow.fromWebContents(e.sender));
  // stacked up from the lower right, starting a new column to the left when the screen is full
  const layout = () => {
    const up = wins.filter((w) => !w.isMinimized());
    fold(up.map((w) => ({ full: w.full, folded: w.byHand, touched: w.touched })), area.height - 24)
      .forEach((folded, i) => { if (folded !== up[i].folded) up[i].webContents.send('collapse', folded); });
    let right = area.x + area.width - 12;
    let bottom = area.y + area.height - 12;
    for (const w of wins) {
      if (w.isMinimized()) continue;
      const height = w.tall;
      if (bottom - height < area.y && bottom < area.y + area.height - 12) { right -= W + 8; bottom = area.y + area.height - 12; }
      w.setBounds({ x: right - W, y: bottom - height, width: W, height });
      bottom -= height + 8;
    }
  };
  const open = () => {
    const win = new BrowserWindow({
      width: W,
      height: H,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      show: false,
      backgroundColor: '#0b0e11',
      title: 'NouGen Trckr Ticker',
      webPreferences: { preload: path.join(__dirname, 'preload.js') },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.tall = win.full = H;
    win.folded = false;
    wins.push(win);
    win.on('minimize', layout);
    win.on('restore', layout);
    layout();
    return win.loadFile('index.html').then(() => win.showInactive());
  };
  const sync = () => {
    refreshViews();
    while (wins.length > shown.length) wins.pop().destroy();
    const added = [];
    while (wins.length < shown.length) added.push(open());
    return Promise.all(added);
  };

  // only the main ticker (the bottom one) gets the stream picker
  ipcMain.handle('snapshot', (e) => { const i = indexOf(e); const why = i === 0 && Date.now() - switched.at < 4000 ? switched.why : ''; return { ...snapshot(i), main: i === 0, why, ...lastEvents(shown[i]) }; });
  ipcMain.handle('streams', () => choices(sessions(), readViews()[0], describeOnce));
  ipcMain.handle('pick', async (e, key) => {
    if (indexOf(e) !== 0) return;
    const views = pick(readViews(), key, sessions(), (s, all) => viewFor(withChildren(s, all)));
    fs.writeFileSync(viewFile, JSON.stringify(views, null, 2) + '\n');
    held[0] = null;
    await sync();
  });
  ipcMain.handle('toggle', () => {
    const last = segments[segments.length - 1];
    if (last[1] === null) last[1] = Date.now(); else segments.push([Date.now(), null]);
    save();
  });
  ipcMain.handle('reset', () => { segments = [[Date.now(), null]]; save(); });
  // hug the content, keeping the stack's bottom edge where it is
  ipcMain.handle('fit', (e, height, folded) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const h = Math.ceil(height);
    if (h <= 0 || win.isMinimized() || (h === win.tall && folded === win.folded)) return;
    win.tall = h;
    win.folded = folded;
    if (!folded) win.full = h;
    layout();
  });
  // the collapse button: remember it, so the auto-fit respects what was chosen
  ipcMain.handle('choose', (e, folded) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    win.byHand = folded;
    win.touched = folded ? 0 : Date.now();
  });
  ipcMain.handle('minimize', (e) => BrowserWindow.fromWebContents(e.sender).minimize());
  // closing one of several drops just that ticker
  ipcMain.handle('close', (e) => {
    const i = indexOf(e);
    if (wins.length < 2 || i < 0) return app.quit();
    const views = readViews();
    views.splice(i, 1);
    held.splice(i, 1);
    fs.writeFileSync(viewFile, JSON.stringify(views, null, 2) + '\n');
    wins.splice(i, 1)[0].destroy();
    sync();
    layout();
  });

  app.on('will-quit', feed(__dirname));
  await loadPrices();
  setInterval(loadPrices, 30 * 60 * 1000);
  await sync();
  setInterval(sync, 3000);

  if (process.env.TICKER_SHOT) {
    setTimeout(async () => {
      for (const [i, w] of wins.entries()) {
        fs.writeFileSync(process.env.TICKER_SHOT.replace(/\.png$/, i ? `-${i + 1}.png` : '.png'), (await w.webContents.capturePage()).toPNG());
        console.log('BOUNDS', i + 1, JSON.stringify(w.getBounds()), 'WORKAREA', JSON.stringify(area));
      }
    }, Number(process.env.TICKER_SHOT_MS) || 3000);
  }
});

app.on('window-all-closed', () => app.quit());
