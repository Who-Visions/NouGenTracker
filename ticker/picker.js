'use strict';
// The main ticker's dropdown: what can be picked, and what picking does to view.json.
const DAY = 24 * 60 * 60 * 1000;
const LIVE = 10 * 60 * 1000;
const PER_GROUP = 6;

const age = (ms) => (ms < 60000 ? 'now' : ms < 3600000 ? `${Math.floor(ms / 60000)}m` : `${Math.floor(ms / 3600000)}h`);

// list: sessions newest first; current: the main ticker's entry in view.json
function choices(list, current, describe, now = Date.now()) {
  const picked = current && !current.auto ? current.ids?.[0] : null;
  const group = (title, wanted) => {
    const options = [];
    for (const s of list) {
      if (options.length >= PER_GROUP) break;
      if (!wanted(s) || (now - s.mtime > DAY && s.id !== picked)) continue;
      const label = describe(s).title;
      if (label === '(untitled)') continue;
      options.push({ key: s.id, label, age: age(now - s.mtime), live: now - s.mtime < LIVE, selected: s.id === picked });
    }
    return { title, options };
  };
  return [
    { options: [
      { key: 'auto', label: 'Auto · follow the newest', selected: !!current?.auto },
      { key: 'all', label: 'Everything on this PC', selected: !current },
    ] },
    group('THIS PC', (s) => s.app !== 'remote'),
    group('OTHER MACHINES', (s) => s.app === 'remote'),
  ].filter((g) => g.options.length);
}

// returns the new view list; only the first (main) entry changes
function pick(views, key, list, viewOf) {
  let view;
  if (key === 'auto') view = { auto: true };
  else if (key === 'all') view = null;
  else {
    const hit = list.find((s) => s.id === key);
    if (!hit) return views;
    view = viewOf(hit, list);
  }
  return [view, ...views.slice(1)];
}

module.exports = { choices, pick };
