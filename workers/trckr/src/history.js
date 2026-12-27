// Fleet history from the committed dailies: a faithful port of fleet_summary.py.
//
// The machines' scheduled exports already commit dailies/<machine>/<YYYY-MM-DD>.json to the public
// NouGenTracker repo. This reads them (no token, no new store), prices every model bucket the way
// fleet_summary._bill / _bill_cold do, and sums tokens the way canonical_summary does:
//   list cost      input*in + cache_creation*1.25*in + cache_read*cr + (output+reasoning)*out
//   no-cache cost  (input + cache_creation + cache_read)*in + (output+reasoning)*out
//   then validate_and_clamp_accounting: no-cache never below list, both rounded to cents.
// Tokens and confidence come from each record's exact and estimated buckets (canonical_summary).
// Only top-level dailies/<machine>/<date>.json count: archive-* folders hold superseded counters.
// Prices: the dated bands history_prices.py exported from token_tracker.price_for, then the same
// fallback rules the Python uses (free lanes, synthetic, -thinking, variant suffixes, $1/$4 default).
import { HISTORY_PRICES } from './history_prices.js';

export const BUCKET_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation', 'cache_read', 'reasoning'];
export const WINDOWS = { '24h': 1, '7d': 7, '30d': 30, '1y': 365 };
export const DAILIES_REPO = { owner: 'Who-Visions', repo: 'NouGenTracker', ref: 'main' };
export const SOURCE_LABEL = 'NouGen fleet dailies (committed per-machine exports)';
// Uncached file reads per call. A 1y window on a cold cache takes a few calls; each returns
// next_since until the window is complete, the same way the fleet tracker_spend tool pages.
export const MAX_FETCHES = 40;
const LISTING_TTL = 600;
// Last good listing, served when GitHub refuses (anonymous calls share a rate limit per egress IP).
const STALE_TTL = 7 * 86400;
const BLOB_TTL = 30 * 86400;
const RESULT_TTL = 600;
const DAY = 86400000;

// ---- pricing -----------------------------------------------------------------------------------

function normalizeModelName(name) {
  if (!name) return '';
  let s = String(name).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '');
  s = s.toLowerCase().trim().replace(/[\s/_]+/g, '-').replace(/[^a-z0-9.-]+/g, '').replace(/-+/g, '-');
  return s.replace(/^-+|-+$/g, '');
}

// [input, output, cache_read, source] in USD per 1M tokens for a model on a day.
export function priceFor(model, day, prices = HISTORY_PRICES) {
  const bands = prices.dated[model];
  if (bands && bands.length) {
    let pick = bands[0];
    for (const b of bands) if (b.from <= day) pick = b;
    return pick.rate;
  }
  const raw = String(model || '').replace(' (estimated)', '').trim();
  if (raw.endsWith(':free') || prices.free.includes(raw)) return [0, 0, 0, 'doc'];
  let key = normalizeModelName(raw);
  if (!key) return prices.default;
  if (key.endsWith(':free') || prices.free.includes(key) || key === 'synthetic') return [0, 0, 0, 'doc'];
  if (key.startsWith('claude-') && key.endsWith('-thinking')) key = key.slice(0, -'-thinking'.length);
  if (prices.flat[key]) return prices.flat[key];
  // Variant family: strip one known suffix at a time, never collapse a real segment.
  const parts = key.split('-');
  while (parts.length > 1 && prices.variant_suffixes.includes(parts[parts.length - 1])) {
    parts.pop();
    const hit = prices.flat[parts.join('-')];
    if (hit) return [hit[0], hit[1], hit[2], 'est'];
  }
  return prices.default;
}

const int = (v) => Math.trunc(Number(v) || 0);

export function bill(model, bucket, day, prices) {
  const [inp, out, cr] = priceFor(model, day, prices);
  const b = bucket || {};
  return (int(b.input_tokens) * inp + int(b.cache_creation) * 1.25 * inp + int(b.cache_read) * cr + (int(b.output_tokens) + int(b.reasoning)) * out) / 1e6;
}

// The list cost split by what was billed: fresh input, cache reads, cache writes (1.25x input),
// output (reasoning billed as output). The four parts add up to bill() exactly.
export const PART_FIELDS = ['input_tokens', 'cache_read', 'cache_creation', 'output_tokens'];
export function billParts(model, bucket, day, prices) {
  const [inp, out, cr] = priceFor(model, day, prices);
  const b = bucket || {};
  return {
    input_tokens: (int(b.input_tokens) * inp) / 1e6,
    cache_read: (int(b.cache_read) * cr) / 1e6,
    cache_creation: (int(b.cache_creation) * 1.25 * inp) / 1e6,
    output_tokens: ((int(b.output_tokens) + int(b.reasoning)) * out) / 1e6,
  };
}

export function billCold(model, bucket, day, prices) {
  const [inp, out] = priceFor(model, day, prices);
  const b = bucket || {};
  return ((int(b.input_tokens) + int(b.cache_creation) + int(b.cache_read)) * inp + (int(b.output_tokens) + int(b.reasoning)) * out) / 1e6;
}

const cents = (v) => Math.round(v * 100) / 100;
const zero = () => Object.fromEntries(BUCKET_FIELDS.map((f) => [f, 0]));
const zeroParts = () => Object.fromEntries(PART_FIELDS.map((f) => [f, 0]));
const tokensOf = (b) => BUCKET_FIELDS.reduce((s, f) => s + int((b || {})[f]), 0);

// ---- windows -----------------------------------------------------------------------------------

// Today's date in Eastern time, YYYY-MM-DD: dailies are written per local day.
export function easternDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

// fleet_summary(days=N): every daily dated on or after today minus N days, through today.
// So 24h is yesterday and today (today still partial), 1y is the same date last year through today.
export function windowRange(window, today) {
  const n = WINDOWS[window];
  if (!n) throw new Error(`window must be one of ${Object.keys(WINDOWS).join(', ')}`);
  return { since: addDays(today, -n), until: today };
}

export function daysBetween(since, until) {
  const out = [];
  for (let d = since; d <= until; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---- summing -----------------------------------------------------------------------------------

export function emptySums(since, until) {
  return { since, until, list_cost: 0, no_cache_cost: 0, exact: zero(), estimated: zero(), parts_usd: zeroParts(), invocations: 0, days: [], partial_days: [], machines: {}, models: {}, counters: [] };
}

// Antigravity's counts are real, so its "(estimated)" label does not split them off: they join the exact
// bucket. Muse's cache split is a real estimate and stays apart. Same rule as fleet_summary.count_in_full.
function countInFull(rec) {
  const labeled = Object.keys(rec.models || {}).filter((m) => m.includes('(estimated)'));
  if (!labeled.some((m) => /gemini|claude|gpt/i.test(m)) || labeled.some((m) => /muse/i.test(m))) return rec;
  const exact = {};
  for (const f of BUCKET_FIELDS) exact[f] = int((rec.exact || {})[f]) + int((rec.estimated || {})[f]);
  return { ...rec, exact, estimated: {} };
}

// Fold records (already inside the window) into sums. Plain JSON in and out, so partial sums from
// paged calls merge with mergeSums.
export function addRecords(sums, records, prices) {
  const days = new Set(sums.days);
  const partial = new Set(sums.partial_days);
  const counters = new Set(sums.counters);
  for (const raw of records) {
    const rec = countInFull(raw);
    const day = rec.date;
    const m = (sums.machines[rec.machine] ||= { list_cost: 0, no_cache_cost: 0, tokens: 0, invocations: 0, days: [] });
    days.add(day);
    if (!m.days.includes(day)) m.days.push(day);
    if (rec.partial) partial.add(day);
    if (rec.counter) counters.add(rec.counter);
    const inv = int(rec.invocations);
    m.invocations += inv;
    sums.invocations += inv;
    for (const f of BUCKET_FIELDS) {
      sums.exact[f] += int((rec.exact || {})[f]);
      sums.estimated[f] += int((rec.estimated || {})[f]);
    }
    m.tokens += tokensOf(rec.exact) + tokensOf(rec.estimated);
    for (const [model, bucket] of Object.entries(rec.models || {})) {
      const cost = bill(model, bucket, day, prices);
      const cold = billCold(model, bucket, day, prices);
      const parts = billParts(model, bucket, day, prices);
      sums.parts_usd ||= zeroParts();
      for (const f of PART_FIELDS) sums.parts_usd[f] += parts[f];
      const row = (sums.models[model] ||= { list_cost: 0, no_cache_cost: 0, tokens: 0, price_source: priceFor(model, day, prices)[3] });
      row.list_cost += cost;
      row.no_cache_cost += cold;
      row.tokens += tokensOf(bucket);
      m.list_cost += cost;
      m.no_cache_cost += cold;
      sums.list_cost += cost;
      sums.no_cache_cost += cold;
    }
  }
  sums.days = [...days].sort();
  sums.partial_days = [...partial].sort();
  sums.counters = [...counters].sort();
  return sums;
}

export function mergeSums(a, b) {
  const out = JSON.parse(JSON.stringify(a));
  out.since = a.since < b.since ? a.since : b.since;
  out.until = a.until > b.until ? a.until : b.until;
  out.list_cost += b.list_cost;
  out.no_cache_cost += b.no_cache_cost;
  out.invocations += b.invocations;
  out.parts_usd ||= zeroParts();
  for (const f of PART_FIELDS) out.parts_usd[f] += (b.parts_usd || {})[f] || 0;
  for (const f of BUCKET_FIELDS) {
    out.exact[f] += b.exact[f];
    out.estimated[f] += b.estimated[f];
  }
  out.days = [...new Set([...a.days, ...b.days])].sort();
  out.partial_days = [...new Set([...a.partial_days, ...b.partial_days])].sort();
  out.counters = [...new Set([...a.counters, ...b.counters])].sort();
  for (const [k, v] of Object.entries(b.machines)) {
    const m = (out.machines[k] ||= { list_cost: 0, no_cache_cost: 0, tokens: 0, invocations: 0, days: [] });
    m.list_cost += v.list_cost; m.no_cache_cost += v.no_cache_cost; m.tokens += v.tokens; m.invocations += v.invocations;
    m.days = [...new Set([...m.days, ...v.days])].sort();
  }
  for (const [k, v] of Object.entries(b.models)) {
    const m = (out.models[k] ||= { list_cost: 0, no_cache_cost: 0, tokens: 0, price_source: v.price_source });
    m.list_cost += v.list_cost; m.no_cache_cost += v.no_cache_cost; m.tokens += v.tokens;
  }
  return out;
}

// Every number per window, the way it is sold: tokens and dollars per part, then the totals.
// usd per part is null where the source keeps only a total (Trckr turns store one cost per turn).
export function breakdown(t, usd, { list, cold }) {
  const part = (tokens, v) => ({ tokens, usd: v == null ? null : cents(v) });
  const u = usd || {};
  return {
    input: part(t.input, usd ? u.input_tokens : null),
    cache_read: part(t.cache_read, usd ? u.cache_read : null),
    cache_write: part(t.cache_write, usd ? u.cache_creation : null),
    output: part(t.output, usd ? u.output_tokens : null),
    reasoning_tokens: t.reasoning,
    reasoning_billed_as: 'output',
    total_tokens: t.input + t.cache_read + t.cache_write + t.output + t.reasoning,
    cost_with_cache_usd: list,
    cost_no_cache_usd: cold,
    saved_usd: cents(cold - list),
    saved_pct: cold ? (cold - list) / cold : null,
  };
}

// The rendered view of sums for a window: what the MCP tool, /v1/history and the extension show.
// machineFirst: first committed day per machine, so a machine is not "missing" before it joined.
export function finalize(sums, { window = null, machineFirst = {}, top = 5 } = {}) {
  // validate_and_clamp_accounting: cold below realistic is clamped up, both to cents.
  const list = cents(Math.max(0, sums.list_cost));
  const cold = cents(Math.max(sums.no_cache_cost, Math.max(0, sums.list_cost)));
  const exact = tokensOf(sums.exact);
  const est = tokensOf(sums.estimated);
  const both = (f) => sums.exact[f] + sums.estimated[f];
  const prompt = both('input_tokens') + both('cache_read') + both('cache_creation');
  const expected = daysBetween(sums.since, sums.until);
  const covered = new Set(sums.days);
  const missing = expected.filter((d) => !covered.has(d));
  const machines = Object.entries(sums.machines).map(([machine, m]) => {
    const from = machineFirst[machine] && machineFirst[machine] > sums.since ? machineFirst[machine] : sums.since;
    const have = new Set(m.days);
    return { machine, list_cost_usd: cents(m.list_cost), no_cache_cost_usd: cents(Math.max(m.no_cache_cost, m.list_cost)), tokens: m.tokens, invocations: m.invocations, days_covered: m.days.length, days_missing: daysBetween(from, sums.until).filter((d) => !have.has(d)).length };
  }).sort((a, b) => b.list_cost_usd - a.list_cost_usd);
  const models = Object.entries(sums.models).map(([model, m]) => ({ model, list_cost_usd: cents(m.list_cost), no_cache_cost_usd: cents(Math.max(m.no_cache_cost, m.list_cost)), tokens: m.tokens, price_source: m.price_source }))
    .sort((a, b) => b.list_cost_usd - a.list_cost_usd);
  const warnings = [];
  if (!sums.days.length) warnings.push('no dailies in this window: zero means no telemetry, not measured zero');
  if (sums.counters.length > 1) warnings.push(`counting cohorts ${sums.counters.join(', ')} in one window: machines count with different logic`);
  return {
    source: 'dailies',
    source_label: SOURCE_LABEL,
    window,
    since: sums.since,
    until: sums.until,
    list_cost_usd: list,
    no_cache_cost_usd: cold,
    savings_usd: cents(cold - list),
    savings_pct: cold ? (cold - list) / cold : null,
    cache_rate: prompt ? both('cache_read') / prompt : null,
    breakdown: breakdown({
      input: both('input_tokens'), cache_read: both('cache_read'), cache_write: both('cache_creation'),
      output: both('output_tokens'), reasoning: both('reasoning'),
    }, sums.parts_usd || zeroParts(), { list, cold }),
    tokens: exact + est,
    exact_tokens: exact,
    estimated_tokens: est,
    confidence: exact + est ? exact / (exact + est) : null,
    invocations: sums.invocations,
    machines_covered: machines.length,
    days_expected: expected.length,
    days_covered: sums.days.length,
    days_missing: missing.length,
    missing_days: missing.length > 40 ? [...missing.slice(0, 20), '...', ...missing.slice(-5)] : missing,
    partial_days: sums.partial_days,
    machines,
    models: models.slice(0, top),
    more_models: Math.max(0, models.length - top),
    warnings,
  };
}

// ---- reading the committed dailies ---------------------------------------------------------------

const PATH_RE = /^dailies\/([^/]+)\/(\d{4}-\d{2}-\d{2})\.json$/;

// Only the fields the sums read: the rest (sketch, provider_stats) stays out of the cache.
export function slim(rec) {
  if (!rec || typeof rec !== 'object' || !rec.date || !rec.machine) return null;
  return { machine: rec.machine, date: rec.date, counter: rec.counter || null, partial: !!rec.partial, invocations: int(rec.invocations), exact: rec.exact || {}, estimated: rec.estimated || {}, models: rec.models || {} };
}

async function cached(cache, key, ttl, make) {
  const req = new Request(key);
  if (cache) {
    const hit = await cache.match(req);
    if (hit) return { value: await hit.json(), cached: true };
  }
  const value = await make();
  if (cache && value != null) await cache.put(req, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` } }));
  return { value, cached: false };
}

// One listing of every dailies file with its blob sha (git trees API). `token` is optional and only
// raises GitHub's rate limit; the repo is public.
export async function listDailies({ fetchImpl, cache, repo = DAILIES_REPO, token }) {
  const url = `https://api.github.com/repos/${repo.owner}/${repo.repo}/git/trees/${repo.ref}?recursive=1`;
  const { value } = await cached(cache, `https://trckr.cache/dailies-tree/${repo.owner}/${repo.repo}/${repo.ref}`, LISTING_TTL, async () => {
    const auth = token ? { authorization: `Bearer ${token}` } : {};
    const r = await fetchImpl(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'nougen-trckr', ...auth } });
    const stale = new Request(`https://trckr.cache/dailies-stale/${repo.owner}/${repo.repo}/${repo.ref}`);
    if (!r.ok) {
      const last = cache ? await cache.match(stale) : null;
      if (last) return { ...(await last.json()), stale: true };
      throw new Error(`dailies listing: GitHub answered ${r.status}`);
    }
    const body = await r.json();
    const files = [];
    for (const t of body.tree || []) {
      const m = t.type === 'blob' && PATH_RE.exec(t.path);
      if (m) files.push({ machine: m[1], date: m[2], path: t.path, sha: t.sha });
    }
    const listing = { sha: body.sha, truncated: !!body.truncated, files };
    if (cache) await cache.put(stale, new Response(JSON.stringify(listing), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${STALE_TTL}` } }));
    return listing;
  });
  return value;
}

// Read the window's dailies from `since`, whole days at a time, stopping before a day that would
// take more than maxFetches uncached file reads (or maxOps cache reads) in this call.
// Returns { records, next_since } where next_since is the first day not yet read.
export async function readWindow({ fetchImpl, cache, listing, since, until, repo = DAILIES_REPO, maxFetches = MAX_FETCHES, maxOps = MAX_FETCHES * 3 }) {
  const byDay = new Map();
  for (const f of listing.files) if (f.date >= since && f.date <= until) (byDay.get(f.date) || byDay.set(f.date, []).get(f.date)).push(f);
  const records = [];
  let fetched = 0;
  let ops = 0;
  for (const day of [...byDay.keys()].sort()) {
    const files = byDay.get(day);
    if (ops + files.length > maxOps && records.length) return { records, next_since: day };
    const loaded = [];
    for (const f of files) {
      const key = `https://trckr.cache/dailies-blob/${f.sha}`;
      const hit = cache ? await cache.match(new Request(key)) : null;
      ops += 1;
      loaded.push({ f, key, hit: hit ? await hit.json() : undefined });
    }
    const cold = loaded.filter((x) => x.hit === undefined).length;
    if (cold && fetched + cold > maxFetches) return { records, next_since: day };
    for (const x of loaded) {
      let rec = x.hit;
      if (rec === undefined) {
        const r = await fetchImpl(`https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${repo.ref}/${x.f.path}`);
        fetched += 1;
        if (!r.ok) throw new Error(`dailies ${x.f.path}: ${r.status}`);
        rec = slim(await r.json());
        if (cache && rec) {
          await cache.put(new Request(x.key), new Response(JSON.stringify(rec), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${BLOB_TTL}` } }));
          ops += 1;
        }
      }
      if (rec) records.push(rec);
    }
  }
  return { records, next_since: null };
}

export function machineFirstDays(listing) {
  const first = {};
  for (const f of listing.files) if (!first[f.machine] || f.date < first[f.machine]) first[f.machine] = f.date;
  return first;
}

// Resolve the window a call asks for: a named window ending today (Eastern), or since/until days.
export function resolveRange({ window, since, until, now = new Date() }) {
  const today = easternDay(now);
  if (window && !(since || until)) return { window, ...windowRange(window, today) };
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const s = since && day.test(since) ? since : addDays(today, -7);
  const u = until && day.test(until) ? until : today;
  if (s > u) throw new Error('since is after until');
  return { window: null, since: s, until: u };
}

// One call: reads what it can of the window within the per-call budget and returns the window's
// view so far. Progress is kept in the cache under the dailies tree sha, so calling again with the
// same window carries on from next_since; when next_since is null the window is complete.
export async function fleetHistory({ fetchImpl, cache = null, window = '7d', since, until, now = new Date(), repo, maxFetches, prices, token } = {}) {
  const range = resolveRange({ window, since, until, now });
  const listing = await listDailies({ fetchImpl, cache, repo, token });
  const progressKey = `https://trckr.cache/dailies-progress/${listing.sha}/${range.since}/${range.until}`;
  let prior = null;
  if (cache) {
    const hit = await cache.match(new Request(progressKey));
    if (hit) prior = await hit.json();
  }
  let sums = prior ? prior.sums : emptySums(range.since, range.until);
  let next_since = prior ? prior.next_since : range.since;
  if (next_since) {
    const read = await readWindow({ fetchImpl, cache, listing, since: next_since, until: range.until, repo, maxFetches });
    sums = addRecords(sums, read.records, prices);
    next_since = read.next_since;
    if (cache) await cache.put(new Request(progressKey), new Response(JSON.stringify({ sums, next_since }), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${next_since ? 3600 : RESULT_TTL}` } }));
  }
  const view = finalize(sums, { window: range.window, machineFirst: machineFirstDays(listing) });
  // While the window is still being read, days after next_since are unread, not missing.
  if (next_since) {
    const unread = daysBetween(next_since, range.until).length;
    view.days_unread = unread;
    view.days_missing = Math.max(0, view.days_missing - unread);
    view.missing_days = view.missing_days.filter((d) => d < next_since);
  }
  const stale = !!listing.stale;
  if (stale) view.warnings = [...view.warnings, 'GitHub refused the listing refresh: totals use the last good file list (up to 7 days old) and may miss newer dailies'];
  return { ...view, next_since, complete: !next_since && !stale, repo_tree: listing.sha, listing_truncated: !!listing.truncated, listing_stale: stale };
}

// Plain-text lines for the MCP tool's content.
const money = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v) => (v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(1)}%`);
export function historyText(h) {
  const lines = [
    `${h.window || `${h.since} to ${h.until}`}: ${money(h.list_cost_usd)} at list price, ${money(h.no_cache_cost_usd)} with no cache, saved ${money(h.savings_usd)} (${pct(h.savings_pct)}). Cache rate ${pct(h.cache_rate)}.`,
    `${Number(h.tokens || 0).toLocaleString('en-US')} tokens (${pct(h.confidence)} exact), ${Number(h.invocations || 0).toLocaleString('en-US')} invocations, ${h.machines_covered} machines, ${h.days_covered} of ${h.days_expected} days covered, ${h.days_missing} missing.`,
    `Source: ${h.source_label}, ${h.since} to ${h.until}.`,
  ];
  for (const m of h.machines || []) lines.push(`  ${m.machine}: ${money(m.list_cost_usd)}, ${m.days_covered} days, ${m.days_missing} missing`);
  for (const m of h.models || []) lines.push(`  ${m.model}: ${money(m.list_cost_usd)} (no cache ${money(m.no_cache_cost_usd)})`);
  if (h.next_since) lines.push(`Partial: read through the day before ${h.next_since}. Call again with the same window to read the rest.`);
  for (const w of h.warnings || []) lines.push(`Note: ${w}`);
  return lines.join('\n');
}

// Midnight Eastern at the start of a YYYY-MM-DD day, as an ISO instant (Trckr turns are stored UTC).
export function easternMidnightIso(day) {
  const guess = Date.parse(`${day}T05:00:00Z`);
  const hour = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(guess));
  return new Date(guess - hour * 3600000).toISOString();
}

// An outside account's history: its own Trckr turns only, never the fleet's dailies.
export async function tenantHistory(store, tenant, { window, since, until, now = new Date() } = {}) {
  const range = resolveRange({ window, since, until, now });
  const q = { since: easternMidnightIso(range.since), until: easternMidnightIso(addDays(range.until, 1)) };
  const [models, lanes, days] = await Promise.all([
    store.usage(tenant, { group_by: 'model', ...q }),
    store.usage(tenant, { group_by: 'lane', ...q }),
    store.usage(tenant, { group_by: 'day', ...q }),
  ]);
  const sum = (rows, f) => rows.reduce((s, r) => s + (r[f] || 0), 0);
  const list = sum(models, 'cost_usd');
  const saved = sum(models, 'cache_savings_usd');
  const read = sum(models, 'cache_read');
  const prompt = sum(models, 'input') + read + sum(models, 'cache_write');
  const turns = sum(models, 'turns');
  const estTurns = sum(models, 'estimated_turns');
  const unpriced = sum(models, 'unpriced');
  const expected = daysBetween(range.since, range.until);
  const have = new Set(days.map((d) => d.key));
  const missing = expected.filter((d) => !have.has(d));
  return {
    source: 'trckr_turns',
    source_label: 'Your Trckr turns (recorded per turn by your hook or extension)',
    window: range.window,
    since: range.since,
    until: range.until,
    list_cost_usd: cents(list),
    no_cache_cost_usd: cents(list + saved),
    savings_usd: cents(saved),
    savings_pct: list + saved ? saved / (list + saved) : null,
    cache_rate: prompt ? read / prompt : null,
    breakdown: breakdown({
      input: sum(models, 'input'), cache_read: read, cache_write: sum(models, 'cache_write'),
      output: sum(models, 'output'), reasoning: sum(models, 'reasoning'),
    }, null, { list: cents(list), cold: cents(list + saved) }),
    tokens: sum(models, 'total_tokens'),
    exact_tokens: null,
    estimated_tokens: null,
    confidence: turns ? (turns - estTurns) / turns : null,
    confidence_basis: 'share of turns with provider-reported (not locally estimated) usage',
    invocations: turns,
    machines_covered: lanes.length,
    days_expected: expected.length,
    days_covered: expected.length - missing.length,
    days_missing: missing.length,
    missing_days: missing.length > 40 ? [...missing.slice(0, 20), '...', ...missing.slice(-5)] : missing,
    partial_days: [],
    machines: lanes.map((l) => ({ machine: l.key, list_cost_usd: cents(l.cost_usd), no_cache_cost_usd: cents(l.cost_usd + l.cache_savings_usd), tokens: l.total_tokens, invocations: l.turns })),
    models: models.slice(0, 5).map((m) => ({ model: m.key, list_cost_usd: cents(m.cost_usd), no_cache_cost_usd: cents(m.cost_usd + m.cache_savings_usd), tokens: m.total_tokens })),
    more_models: Math.max(0, models.length - 5),
    unpriced_turns: unpriced,
    warnings: [
      ...(turns ? [] : ['no Trckr turns in this window yet']),
      ...(unpriced ? [`${unpriced} turn(s) have no published price, so spend is higher than shown`] : []),
    ],
    next_since: null,
    complete: true,
  };
}
