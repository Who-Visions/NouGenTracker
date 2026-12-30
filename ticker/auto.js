'use strict';
// Which session each self-switching ticker shows.
const QUIET_MS = 2 * 60 * 1000;
const TYPED_MS = 10 * 60 * 1000; // how long your last message keeps the main ticker there
const PENDING_MS = 30 * 60 * 1000; // a running tool call counts as work for this long

// held: the id each auto ticker shows now; list: sessions; taken: ids pinned elsewhere.
// The first ticker goes where a person last typed, while that is recent or still working.
// Otherwise a ticker stays on its session while it works, then moves to the newest one nobody shows.
const alive = (s, now) => !!s && (now - s.mtime < QUIET_MS || (s.pending && now - s.mtime < PENDING_MS));

function focus(list, now = Date.now(), taken = []) {
  const last = list.filter((s) => s.typed && !taken.includes(s.id)).sort((a, b) => b.typed - a.typed)[0];
  return last && (now - last.typed < TYPED_MS || alive(last, now)) ? last : null;
}

function assign(held, list, now = Date.now(), taken = []) {
  const at = new Map(list.map((s) => [s.id, s]));
  const mine = focus(list, now, taken)?.id;
  const next = held.map((id, i) => {
    if (i === 0 && mine) return mine;
    return id && id !== mine && alive(at.get(id), now) && !taken.includes(id) ? id : null;
  });
  const newestFirst = [...list].sort((a, b) => b.mtime - a.mtime);
  return next.map((id, i) => {
    if (id) return id;
    const used = [...taken, ...next];
    const old = held[i] && at.has(held[i]) && !used.includes(held[i]) ? held[i] : null;
    const fresh = newestFirst.find((s) => !used.includes(s.id));
    const pick = fresh && (!old || fresh.mtime > at.get(old).mtime) ? fresh.id : old;
    next[i] = pick;
    return pick;
  });
}

module.exports = { assign, focus, QUIET_MS, TYPED_MS };
