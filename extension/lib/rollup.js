// Time roll-ups for the ledger the extension keeps in the browser. Pure and deterministic:
// the same turns and the same time zone always give the same buckets and the same sums.
// Money is summed in integer nano-dollars, never floats.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NouGenTrckrRollup = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const PERIODS = ['minute', 'hour', 'day', 'week', 'month', 'year'];

  // Wall-clock parts of an instant in one IANA time zone (default: the browser's own).
  function parts(at, timeZone) {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const o = {};
    for (const p of f.formatToParts(new Date(at))) o[p.type] = p.value;
    return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute };
  }

  const pad = (n) => String(n).padStart(2, '0');

  // ISO 8601 week (Monday start, week 1 holds the year's first Thursday) of a calendar date.
  function isoWeek(y, mo, d) {
    const t = new Date(Date.UTC(y, mo - 1, d));
    const dow = (t.getUTCDay() + 6) % 7;
    t.setUTCDate(t.getUTCDate() - dow + 3);
    const wy = t.getUTCFullYear();
    const first = new Date(Date.UTC(wy, 0, 4));
    const wk = 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
    return `${wy}-W${pad(wk)}`;
  }

  function bucketKey(at, period, timeZone) {
    const p = parts(at, timeZone);
    const day = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
    switch (period) {
      case 'minute': return `${day} ${pad(p.h)}:${pad(p.mi)}`;
      case 'hour': return `${day} ${pad(p.h)}:00`;
      case 'day': return day;
      case 'week': return isoWeek(p.y, p.mo, p.d);
      case 'month': return `${p.y}-${pad(p.mo)}`;
      case 'year': return String(p.y);
      default: throw new RangeError(`unknown period ${period}`);
    }
  }

  const promptSize = (t) => (t.input_tokens || 0) + (t.cache_read_tokens || 0) + (t.cache_write_5m_tokens || 0) + (t.cache_write_1h_tokens || 0);

  function emptyRow(key) {
    return { key, turns: 0, sessions: new Set(), tokens: 0, prompt_tokens: 0, cache_read_tokens: 0, output_tokens: 0, cost_nano: 0n, unpriced: 0, estimated: 0 };
  }

  function addTurn(row, t) {
    row.turns++;
    if (t.session) row.sessions.add(t.session);
    const ps = promptSize(t);
    row.prompt_tokens += ps;
    row.cache_read_tokens += t.cache_read_tokens || 0;
    row.output_tokens += t.output_tokens || 0;
    row.tokens += ps + (t.output_tokens || 0);
    if (t.cost_nano === null || t.cost_nano === undefined) row.unpriced++;
    else row.cost_nano += BigInt(t.cost_nano);
    if (t.estimated) row.estimated++;
  }

  function finish(row) {
    return {
      key: row.key,
      turns: row.turns,
      sessions: row.sessions.size,
      tokens: row.tokens,
      output_tokens: row.output_tokens,
      cache_rate: row.prompt_tokens ? row.cache_read_tokens / row.prompt_tokens : null,
      cost_nano: row.cost_nano.toString(),
      cost_usd: Number(row.cost_nano) / 1e9,
      unpriced_turns: row.unpriced,
      estimated: row.estimated > 0,
    };
  }

  // turns: [{ at, session, input_tokens, cache_read_tokens, cache_write_5m_tokens, output_tokens, cost_nano, estimated }]
  // Returns rows newest first.
  function rollup(turns, period, timeZone) {
    const rows = new Map();
    for (const t of turns || []) {
      const key = period === 'session' ? t.session || '(unknown)' : period === 'turn' ? `${t.at}|${t.session}|${t.index}` : bucketKey(t.at, period, timeZone);
      if (!rows.has(key)) rows.set(key, emptyRow(key));
      addTurn(rows.get(key), t);
    }
    const out = [...rows.values()].map(finish);
    if (period === 'session') {
      const last = new Map();
      for (const t of turns || []) if (!last.has(t.session) || t.at > last.get(t.session)) last.set(t.session, t.at);
      return out.sort((a, b) => (last.get(b.key) || '').localeCompare(last.get(a.key) || '') || a.key.localeCompare(b.key));
    }
    return out.sort((a, b) => b.key.localeCompare(a.key));
  }

  // The current bucket for each period, for the "now" readout.
  function current(turns, now, timeZone) {
    const out = {};
    for (const p of PERIODS) {
      const k = bucketKey(now, p, timeZone);
      out[p] = rollup((turns || []).filter((t) => bucketKey(t.at, p, timeZone) === k), p, timeZone)[0] || finish(emptyRow(k));
    }
    return out;
  }

  return { PERIODS, bucketKey, isoWeek, rollup, current };
});
