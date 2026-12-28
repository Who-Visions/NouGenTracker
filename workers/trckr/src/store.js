// D1-backed store. The same code runs in the Worker (env.DB) and locally (dev/d1shim.mjs wraps
// node:sqlite in the D1 API), so the tests exercise the real queries.
import { nanoToUsd, sha256Hex } from './pricing/core.js';
import { confidence, impliedAccounting } from './accounting.js';
import { addDays, easternMidnightIso } from './history.js';
import { cacheView } from './cacheRange.js';

const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');

const SUM_FIELDS = ['turns', 'input', 'output', 'cache_read', 'cache_write', 'reasoning', 'cost_nano', 'savings_nano', 'unpriced', 'local', 'no_tokens', 'shadow', 'shadow_nano',
  'billed_nano', 'estimated_nano', 'estimated_low_nano', 'estimated_high_nano', 'verified_turns', 'estimated_turns', 'reconciled_turns', 'unknown_turns',
  'cache_read_low', 'cache_read_high', 'cost_cache_low_nano', 'cost_cache_high_nano', 'cache_ranged_turns'];

// What a turn's columns read as at each end of its cache range. A row with one cache figure reads the same in both.
const VIEW = {
  high: { input: 'input_tokens', read: 'cache_read_tokens', cost: 'cost_nano', saved: 'savings_nano' },
  low: {
    input: '(input_tokens + cache_read_tokens - COALESCE(cache_read_low_tokens, cache_read_tokens))',
    read: 'COALESCE(cache_read_low_tokens, cache_read_tokens)',
    cost: 'COALESCE(cost_cache_low_nano, cost_nano)',
    saved: 'COALESCE(savings_cache_low_nano, savings_nano)',
  },
};

const GROUPS = {
  model: 'model',
  provider: "COALESCE(provider, 'unknown')",
  lane: 'lane',
  session: "COALESCE(session_id, '-')",
  client: "COALESCE(client, '-')",
  hour: 'substr(at, 1, 13)',
};

function snapRow(r) {
  if (!r) return null;
  return {
    snapshot_id: r.snapshot_id,
    source: r.source,
    source_url: r.source_url,
    page_url: r.page_url,
    fetched_at: r.fetched_at,
    last_seen_at: r.last_seen_at,
    http_status: r.http_status,
    body_sha256: r.body_sha256,
    parser: r.parser,
    models: JSON.parse(r.models_json),
    rejected: JSON.parse(r.rejected_json),
  };
}

// Eastern calendar day for an ISO instant (handles EST/EDT).
const ET_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const easternDay = (iso) => ET_DAY.format(new Date(iso));

// Every table the Worker's SQL touches. test/schema.test.mjs pins this to what the migrations
// create, so it cannot drift in either direction.
export const REQUIRED_TABLES = ['turns', 'snapshots', 'snapshot_reads', 'ingest_keys', 'settings', 'budgets', 'budget_events', 'fetch_log', 'receipts'];

// The stored numbers of a turn row, shaped for a caller's response.
function retainedView(r) {
  return {
    lane: r.lane, session_id: r.session_id, model: r.model, provider: r.provider, at: r.at, status: r.status,
    cost_usd: r.cost_nano === null ? null : nanoToUsd(r.cost_nano),
    tokens: {
      input: r.input_tokens, output: r.output_tokens, cache_read: r.cache_read_tokens,
      cache_write_5m: r.cache_write_5m_tokens, cache_write_1h: r.cache_write_1h_tokens, reasoning: r.reasoning_tokens,
    },
    unknown: r.unknown_json ? JSON.parse(r.unknown_json) : [],
    snapshot_id: r.snapshot_id, source_url: r.source_url, fetched_at: r.price_fetched_at,
  };
}

// Rows that count (src/dedupe.js marks the rest) depend on what is asked, because a mark is a verdict
// on a whole day of every lane.
const COUNTS = 'duplicate_of IS NULL';
// A session's own spend leaves out only copies it holds itself.
const COUNTS_IN_SESSION = "(duplicate_of IS NULL OR duplicate_of LIKE 'daily:%' OR duplicate_of LIKE 'session:%')";
// Part of a day counts live turns: a daily is one row for the whole day and has no time of day.
const IS_DAILY = "(lane LIKE '%-dailies-backfill' OR lane = 'xoah-muse')";
const COUNTS_IN_PART_DAY = `((duplicate_of IS NULL OR duplicate_of LIKE 'daily:%') AND NOT ${IS_DAILY})`;

// The Eastern days a window covers only in part, as [start, end) instants. A window with no end, or one
// ending in the future, covers today as far as it has gone.
export function partDays(since, until, now = new Date()) {
  const days = new Map();
  const end = until && new Date(until) < now ? until : null;
  for (const edge of [since, end]) {
    if (!edge) continue;
    const day = easternDay(edge);
    const start = easternMidnightIso(day);
    if (Date.parse(start) !== Date.parse(edge)) days.set(day, [start, easternMidnightIso(addDays(day, 1))]);
  }
  return [...days.values()];
}

// WHERE text and arguments for the rows that count under one set of usage() filters.
function counting({ since, until, lane, per_session }) {
  if (per_session && !lane) return [COUNTS_IN_SESSION, []];
  // One lane is that lane's own record: the other copy of anything it holds is in another lane.
  const [whole, part] = lane ? ['1 = 1', `NOT ${IS_DAILY}`] : [COUNTS, COUNTS_IN_PART_DAY];
  const parts = partDays(since, until);
  if (!parts.length) return [whole, []];
  return [`CASE WHEN ${parts.map(() => '(at >= ? AND at < ?)').join(' OR ')} THEN ${part} ELSE ${whole} END`, parts.flat()];
}

export function createStore(db) {
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results || [];
  const first = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();

  const requeueDay = (owner, day) => db.prepare(
    "INSERT INTO settings (key, value, created_at) VALUES (?, '', ?) ON CONFLICT(key) DO UPDATE SET created_at = excluded.created_at",
  ).bind(
    `dedupe_day:${day} ${owner}`, new Date().toISOString());

  return {
    // Which of the tables this code needs are missing from the database. A code-only deploy
    // can land ahead of `d1 migrations apply`; this turns the resulting random 500s into one
    // named, checkable fact (see /healthz).
    async missingTables() {
      const rows = await all("SELECT name FROM sqlite_master WHERE type = 'table'");
      const have = new Set(rows.map((r) => r.name));
      return REQUIRED_TABLES.filter((t) => !have.has(t));
    },
    // Current and historical snapshots follow the snapshot_reads timeline, not first-fetch time.
    async latestSnapshot(source) {
      return snapRow(await first(
        `SELECT s.* FROM snapshot_reads r JOIN snapshots s ON s.snapshot_id = r.snapshot_id
          WHERE r.source = ? ORDER BY r.from_at DESC, r.id DESC LIMIT 1`, source));
    },
    async snapshotAt(source, at) {
      return snapRow(await first(
        `SELECT s.* FROM snapshot_reads r JOIN snapshots s ON s.snapshot_id = r.snapshot_id
          WHERE r.source = ? AND r.from_at <= ? ORDER BY r.from_at DESC, r.id DESC LIMIT 1`, source, at));
    },
    // A second read of the same page confirms any price the delta guard held back.
    async confirmSnapshot(snapshot_id, models, at) {
      await run('UPDATE snapshots SET models_json = ?, last_seen_at = ? WHERE snapshot_id = ?', JSON.stringify(models), at, snapshot_id);
    },
    async earliestSnapshot(source) {
      return snapRow(await first('SELECT * FROM snapshots WHERE source = ? ORDER BY fetched_at ASC LIMIT 1', source));
    },
    // Newest read of this page, at or before `at`, that still listed one of these model ids. A model
    // the provider has since dropped from its page keeps its last published rate.
    async lastSnapshotListing(source, ids, at) {
      if (!ids.length) return null;
      const match = ids.map(() => 'instr(models_json, ?) > 0').join(' OR ');
      return snapRow(await first(
        `SELECT * FROM snapshots WHERE source = ? AND fetched_at <= ? AND (${match}) ORDER BY fetched_at DESC LIMIT 1`,
        source, at, ...ids.map((id) => `"model":${JSON.stringify(id)}`)));
    },
    async touchSnapshot(snapshot_id, at) {
      await run('UPDATE snapshots SET last_seen_at = ? WHERE snapshot_id = ?', at, snapshot_id);
    },
    async saveSnapshot(s) {
      await run(
        `INSERT INTO snapshots (snapshot_id, source, source_url, page_url, fetched_at, last_seen_at, http_status, body_sha256, parser, models_json, rejected_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(snapshot_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, models_json = excluded.models_json`,
        s.snapshot_id, s.source, s.source_url, s.page_url, s.fetched_at, s.fetched_at, s.http_status, s.body_sha256, s.parser,
        JSON.stringify(s.models), JSON.stringify(s.rejected || []),
      );
      await run('INSERT INTO snapshot_reads (source, snapshot_id, from_at) VALUES (?, ?, ?)', s.source, s.snapshot_id, s.fetched_at);
    },
    async saveFetchLog(s) {
      await run(
        'INSERT INTO fetch_log (source, at, ok, snapshot_id, attempts_json) VALUES (?, ?, ?, ?, ?)',
        s.source, s.fetched_at, s.ok ? 1 : 0, s.snapshot_id || null, JSON.stringify(s.attempts || []),
      );
    },
    async lastFetch(source) {
      const r = await first('SELECT * FROM fetch_log WHERE source = ? ORDER BY id DESC LIMIT 1', source);
      return r ? { ...r, ok: !!r.ok, attempts: JSON.parse(r.attempts_json) } : null;
    },

    // Upsert one priced turn (see engine.priceTurn) under owner + lane + request_id. meta carries the
    // accounting state (see accounting.js). A verified turn that names an estimate's receipt id
    // (meta.reconciles), or lands on an estimated row's own lane + request_id, replaces that row's
    // numbers in place and marks it reconciled, so the turn is never counted twice.
    async recordTurn(owner, meta, p) {
      const t = p.turn;
      const request_id = meta.request_id || `ngr_${randomHex(12)}`;
      let accounting = meta.accounting || impliedAccounting(meta);
      let id = (await sha256Hex(`${owner}|${meta.lane}|${request_id}`)).slice(0, 32);
      let rowRequestId = request_id;
      let reconciledRequestId = null;
      let reconciledLane = null;
      let supersededId = null;
      if (accounting === 'verified') {
        const target = meta.reconciles
          ? await first("SELECT id, request_id FROM turns WHERE owner = ? AND receipt_id = ? AND accounting IN ('estimated', 'reconciled')", owner, meta.reconciles)
          : await first("SELECT id, request_id FROM turns WHERE owner = ? AND reconciled_lane = ? AND reconciled_request_id = ? AND accounting = 'reconciled'", owner, meta.lane, request_id);
        if (meta.reconciles && !target) throw new Error(`no estimated turn with receipt ${meta.reconciles}`);
        if (target && target.id !== id) {
          // The provider turn may already sit on its own lane + request_id as a plain verified row;
          // fold it into the receipt target so only one billed row remains.
          const own = await first("SELECT id FROM turns WHERE id = ? AND accounting = 'verified'", id);
          if (own) supersededId = own.id;
          id = target.id;
          rowRequestId = target.request_id;
          accounting = 'reconciled';
          reconciledRequestId = request_id;
          reconciledLane = meta.lane;
        }
      }
      const estimated = accounting === 'estimated';
      const cost = p.cost_nano === null ? null : Number(p.cost_nano);
      const low = estimated ? meta.cost_low_nano ?? cost : null;
      const lowCacheCost = p.cost_cache_low_nano === undefined ? null : Number(p.cost_cache_low_nano);
      const high = estimated ? meta.cost_high_nano ?? lowCacheCost ?? cost : null;
      const unknown = meta.unknown?.length ? JSON.stringify(meta.unknown) : null;
      const receipt = `ngr_${id.slice(0, 24)}`;
      const upsert = db.prepare(
        `INSERT INTO turns (id, owner, lane, session_id, request_id, client, provider, model, at,
           input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, reasoning_tokens,
           cache_estimated,
           status, cost_nano, savings_nano, snapshot_id, source_url, price_fetched_at, band_json, reason, received_at, plan,
           accounting, unknown_json, cost_low_nano, cost_high_nano, receipt_id, reconciled_request_id, reconciled_lane,
           cache_read_low_tokens, cache_read_high_tokens, cost_cache_low_nano, savings_cache_low_nano)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           session_id = excluded.session_id, client = excluded.client, provider = excluded.provider, model = excluded.model, at = excluded.at,
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
           cache_write_5m_tokens = excluded.cache_write_5m_tokens, cache_write_1h_tokens = excluded.cache_write_1h_tokens,
           reasoning_tokens = excluded.reasoning_tokens, cache_estimated = excluded.cache_estimated,
           cache_read_low_tokens = excluded.cache_read_low_tokens, cache_read_high_tokens = excluded.cache_read_high_tokens,
           cost_cache_low_nano = excluded.cost_cache_low_nano, savings_cache_low_nano = excluded.savings_cache_low_nano,
           status = excluded.status, cost_nano = excluded.cost_nano,
           savings_nano = excluded.savings_nano, snapshot_id = excluded.snapshot_id, source_url = excluded.source_url,
           price_fetched_at = excluded.price_fetched_at, band_json = excluded.band_json, reason = excluded.reason,
           received_at = excluded.received_at, plan = excluded.plan,
           accounting = CASE WHEN turns.accounting IN ('estimated', 'reconciled') AND excluded.accounting = 'verified' THEN 'reconciled' ELSE excluded.accounting END,
           unknown_json = excluded.unknown_json,
           cost_low_nano = CASE WHEN excluded.accounting = 'estimated' THEN excluded.cost_low_nano END,
           cost_high_nano = CASE WHEN excluded.accounting = 'estimated' THEN excluded.cost_high_nano END,
           receipt_id = COALESCE(turns.receipt_id, excluded.receipt_id),
           reconciled_request_id = COALESCE(excluded.reconciled_request_id, turns.reconciled_request_id,
             CASE WHEN turns.accounting = 'estimated' AND excluded.accounting = 'verified' THEN excluded.request_id END),
           reconciled_lane = COALESCE(excluded.reconciled_lane, turns.reconciled_lane,
             CASE WHEN turns.accounting = 'estimated' AND excluded.accounting = 'verified' THEN excluded.lane END)
         -- A late resend of an estimate never overwrites the verified numbers that reconciled it.
         WHERE NOT (turns.accounting = 'reconciled' AND excluded.accounting = 'estimated')`,
      ).bind(
        id, owner, meta.lane, meta.session_id || null, rowRequestId, meta.client || null,
        p.price?.provider || t.provider || null, t.model, t.at,
        t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_5m_tokens, t.cache_write_1h_tokens, t.reasoning_tokens,
        t.cache_estimated ? 1 : 0,
        p.status, cost, p.cache_savings_usd ? Math.round(p.cache_savings_usd * 1e9) : 0,
        p.price?.ref?.snapshot_id || null, p.price?.ref?.source_url || null, p.price?.ref?.fetched_at || null,
        p.price?.band ? JSON.stringify(p.price.band) : null, p.reason || null, new Date().toISOString(), t.plan || null,
        accounting, unknown, low, high, receipt, reconciledRequestId, reconciledLane,
        t.cache_read_low_tokens ?? null, t.cache_read_high_tokens ?? null, lowCacheCost, p.savings_cache_low_nano === undefined ? null : Number(p.savings_cache_low_nano),
      );
      // A row that leaves its day (a corrected time, or folded into another row) changes that day's totals.
      const was = await all('SELECT id, at FROM turns WHERE id IN (?, ?)', id, supersededId);
      const requeue = was.filter((w) => w.id === supersededId || easternDay(w.at) !== easternDay(t.at)).flatMap((w) => [...new Set([-3600000, 0, 3600000].map((ms) => easternDay(new Date(Date.parse(w.at) + ms).toISOString())))].map((day) => requeueDay(owner, day)));
      // One transaction, so a dedupe pass never sees the day queued with the row still on it.
      if (supersededId) await db.batch([db.prepare('DELETE FROM turns WHERE id = ?').bind(supersededId), upsert, ...requeue]);
      else if (requeue.length) await db.batch([upsert, ...requeue]);
      else await upsert.run();
      const row = await first('SELECT * FROM turns WHERE id = ?', id);
      const out = { id, request_id: rowRequestId, accounting: row?.accounting || accounting, receipt_id: row?.receipt_id || receipt };
      // A late estimate replay was ignored: report what the row actually holds, not the replay's numbers.
      if (row && accounting === 'estimated' && row.accounting === 'reconciled') out.retained = retainedView(row);
      return out;
    },

    // Turns saved while their model had no price. Legacy rows (no plan stored) from a session that
    // also has shadow (free-plan) turns are skipped: re-pricing them without the plan could book
    // free work as billed spend.
    async markRepriceChecked(id, at) {
      await run('UPDATE turns SET reprice_checked_at = ? WHERE id = ?', at, id);
    },

    async listRepriceable(limit = 200) {
      return all(
        `SELECT t.* FROM turns t
          WHERE t.status IN ('unpriced', 'quarantined')
            AND (t.plan IS NOT NULL OR NOT EXISTS (
                  SELECT 1 FROM turns s WHERE s.status = 'shadow' AND s.owner = t.owner AND s.lane = t.lane
                     -- IS (not COALESCE '') keeps the index; NULL and '' no longer match. Prod had 0 '' rows 2026-12-07.
                     AND s.session_id IS t.session_id))
          ORDER BY t.reprice_tried_at IS NOT NULL, t.reprice_tried_at, COALESCE(t.reprice_checked_at, ''), t.at LIMIT ?`,
        limit,
      );
    },
    // Stamp the turns the re-pricer looked at but could not price, so the next pass starts with others.
    async markRepriceTried(ids, at = new Date().toISOString()) {
      for (const id of ids) await run('UPDATE turns SET reprice_tried_at = ? WHERE id = ?', at, id);
    },

    async listTurns(owner, { session_id, lane, since, until, limit = 50 } = {}) {
      const where = ['owner = ?'];
      const args = [owner];
      if (session_id) where.push('session_id = ?'), args.push(session_id);
      if (lane) where.push('lane = ?'), args.push(lane);
      if (since) where.push('at >= ?'), args.push(since);
      if (until) where.push('at < ?'), args.push(until);
      const rows = await all(`SELECT * FROM turns WHERE ${where.join(' AND ')} ORDER BY at DESC LIMIT ?`, ...args, Math.min(Math.max(1, limit), 500));
      return rows.map((r) => ({
        ...r,
        cost_usd: r.cost_nano === null ? null : nanoToUsd(BigInt(r.cost_nano)),
        cache_savings_usd: r.savings_nano ? r.savings_nano / 1e9 : 0,
        band: r.band_json ? JSON.parse(r.band_json) : null,
        band_json: undefined,
        unknown: r.unknown_json ? JSON.parse(r.unknown_json) : [],
        unknown_json: undefined,
        cost_low_usd: r.cost_low_nano === null || r.cost_low_nano === undefined ? null : r.cost_low_nano / 1e9,
        cost_high_usd: r.cost_high_nano === null || r.cost_high_nano === undefined ? null : r.cost_high_nano / 1e9,
        confidence: confidence(r.accounting, r.unknown_json ? JSON.parse(r.unknown_json) : []),
      }));
    },

    // What totals leave out as already counted, for the same filters as usage(). For one lane nothing is
    // left out; there it is the part of the lane that the all-lane total counts under another lane.
    async duplicates(owner, { since, until, session_id, lane, cache, per_session = !!session_id } = {}) {
      const [counts, more] = counting({ since, until, per_session });
      const [own, ownArgs] = lane ? counting({ since, until, lane }) : ['1 = 1', []];
      const where = ['owner = ?', 'duplicate_of IS NOT NULL', `NOT (${counts})`, `(${own})`];
      const args = [owner, ...more, ...ownArgs];
      if (since) where.push('at >= ?'), args.push(since);
      if (until) where.push('at < ?'), args.push(until);
      if (session_id) where.push('session_id = ?'), args.push(session_id);
      if (lane) where.push('lane = ?'), args.push(lane);
      const r = await first(
        `SELECT COUNT(*) AS turns, COALESCE(SUM(${VIEW[cacheView(cache)].cost}), 0) AS nano,
                COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens), 0) AS tokens
           FROM turns WHERE ${where.join(' AND ')}`, ...args);
      return { turns: r.turns, tokens: r.tokens, cost_usd: r.nano / 1e9 };
    },

    // Daily rows that count on whole days but cannot be placed inside the part days of this window.
    async untimedDailies(owner, { since, until, session_id, lane, cache } = {}) {
      const parts = session_id && !lane ? [] : partDays(since, until);
      if (!parts.length) return { rows: 0, tokens: 0, cost_usd: 0 };
      const r = await first(
        `SELECT COUNT(*) AS n, COALESCE(SUM(${VIEW[cacheView(cache)].cost}), 0) AS nano,
                COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens), 0) AS tokens
           FROM turns WHERE owner = ? AND ${lane ? 'lane = ?' : COUNTS}${session_id ? ' AND session_id = ?' : ''} AND ${IS_DAILY} AND (${parts.map(() => '(at >= ? AND at < ?)').join(' OR ')})`, owner, ...(lane ? [lane] : []), ...(session_id ? [session_id] : []), ...parts.flat());
      return { rows: r.n, tokens: r.tokens, cost_usd: r.nano / 1e9 };
    },

    // Totals grouped by model | provider | lane | session | client | day (Eastern). Usage held more
    // than once counts once; per_session keeps each session's own turns (always so for one session).
    async usage(owner, { group_by = 'model', since, until, session_id, lane, cache, per_session = !!session_id } = {}) {
      const v = VIEW[cacheView(cache)];
      const byDay = group_by === 'day';
      const key = byDay ? GROUPS.hour : GROUPS[group_by];
      if (!key) throw new Error(`group_by must be one of ${[...Object.keys(GROUPS).filter((g) => g !== 'hour'), 'day'].join(', ')}`);
      const [counts, more] = counting({ since, until, lane, per_session });
      const where = ['owner = ?', counts];
      const args = [owner, ...more];
      if (since) where.push('at >= ?'), args.push(since);
      if (until) where.push('at < ?'), args.push(until);
      if (session_id) where.push('session_id = ?'), args.push(session_id);
      if (lane) where.push('lane = ?'), args.push(lane);
      // A session rollup (cumulative usage for budgets) counts only when the session has no per-turn rows.
      where.push(`NOT ((status = 'session_rollup' OR request_id LIKE 'rollup:%') AND EXISTS (SELECT 1 FROM turns t2 WHERE t2.owner = turns.owner AND t2.session_id = turns.session_id AND t2.status != 'session_rollup' AND t2.request_id NOT LIKE 'rollup:%'))`);
      const rows = await all(
        `SELECT ${key} AS k, COUNT(*) AS turns,
           SUM(${v.input}) AS input, SUM(output_tokens) AS output, SUM(${v.read}) AS cache_read,
           SUM(cache_write_5m_tokens + cache_write_1h_tokens) AS cache_write, SUM(reasoning_tokens) AS reasoning,
           SUM(COALESCE(${v.cost}, 0)) AS cost_nano, SUM(COALESCE(${v.saved}, 0)) AS savings_nano,
           SUM(CASE WHEN status IN ('unpriced', 'quarantined') THEN 1 ELSE 0 END) AS unpriced,
           SUM(CASE WHEN status = 'local' THEN 1 ELSE 0 END) AS local,
           SUM(CASE WHEN status = 'no_tokens' THEN 1 ELSE 0 END) AS no_tokens,
           SUM(CASE WHEN status = 'shadow' THEN 1 ELSE 0 END) AS shadow,
           SUM(CASE WHEN status = 'shadow' THEN COALESCE(${v.cost}, 0) ELSE 0 END) AS shadow_nano,
           SUM(CASE WHEN status != 'shadow' AND accounting != 'estimated' THEN COALESCE(${v.cost}, 0) ELSE 0 END) AS billed_nano,
           SUM(CASE WHEN status != 'shadow' AND accounting = 'estimated' THEN COALESCE(${v.cost}, 0) ELSE 0 END) AS estimated_nano,
           SUM(CASE WHEN status != 'shadow' AND accounting = 'estimated' THEN COALESCE(cost_low_nano, cost_nano, 0) ELSE 0 END) AS estimated_low_nano,
           SUM(CASE WHEN status != 'shadow' AND accounting = 'estimated' THEN COALESCE(cost_high_nano, cost_nano, 0) ELSE 0 END) AS estimated_high_nano,
           SUM(CASE WHEN accounting = 'verified' THEN 1 ELSE 0 END) AS verified_turns,
           SUM(CASE WHEN accounting = 'estimated' THEN 1 ELSE 0 END) AS estimated_turns,
           SUM(CASE WHEN accounting = 'reconciled' THEN 1 ELSE 0 END) AS reconciled_turns,
           SUM(CASE WHEN unknown_json IS NOT NULL THEN 1 ELSE 0 END) AS unknown_turns,
           SUM(COALESCE(cache_read_low_tokens, cache_read_tokens)) AS cache_read_low, SUM(cache_read_tokens) AS cache_read_high,
           SUM(COALESCE(cost_cache_low_nano, cost_nano, 0)) AS cost_cache_low_nano, SUM(COALESCE(cost_nano, 0)) AS cost_cache_high_nano,
           SUM(CASE WHEN cache_read_low_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_ranged_turns,
           MIN(at) AS first_at, MAX(at) AS last_at
         FROM turns WHERE ${where.join(' AND ')} GROUP BY k`,
        ...args,
      );
      // Which fields had no telemetry, counted per group (e.g. { reasoning: 12, cache: 3 }).
      const unknownRows = rows.some((r) => r.unknown_turns)
        ? await all(`SELECT ${key} AS k, j.value AS f, COUNT(*) AS n FROM turns, json_each(turns.unknown_json) j
                      WHERE turns.unknown_json IS NOT NULL AND ${where.join(' AND ')} GROUP BY k, f`, ...args)
        : [];
      const groups = new Map();
      for (const r of rows) {
        const k = byDay ? easternDay(`${r.k}:00:00Z`) : r.k;
        const g = groups.get(k) || { key: k, ...Object.fromEntries(SUM_FIELDS.map((f) => [f, 0])), unknown_fields: {}, first_at: r.first_at, last_at: r.last_at };
        for (const f of SUM_FIELDS) g[f] += r[f] || 0;
        if (r.first_at < g.first_at) g.first_at = r.first_at;
        if (r.last_at > g.last_at) g.last_at = r.last_at;
        groups.set(k, g);
      }
      for (const u of unknownRows) {
        const g = groups.get(byDay ? easternDay(`${u.k}:00:00Z`) : u.k);
        if (g) g.unknown_fields[u.f] = (g.unknown_fields[u.f] || 0) + u.n;
      }
      const out = [...groups.values()].map((g) => {
        const read = g.input + g.cache_read + g.cache_write;
        return {
          ...g,
          total_tokens: read + g.output,
          cost_usd: g.cost_nano / 1e9,
          // Shadow rows (free plans) are list price, not a bill: actual is the cost without them.
          shadow_cost_usd: g.shadow_nano / 1e9,
          actual_cost_usd: (g.cost_nano - g.shadow_nano) / 1e9,
          // actual splits into billed (verified + reconciled) and estimated (locally counted), so an
          // estimate never reads as a bill: billed + estimated + shadow = cost_usd.
          billed_cost_usd: g.billed_nano / 1e9,
          estimated_cost_usd: g.estimated_nano / 1e9,
          estimated_low_usd: g.estimated_low_nano / 1e9,
          estimated_high_usd: g.estimated_high_nano / 1e9,
          cache_savings_usd: g.savings_nano / 1e9,
          cache_hit_rate: read ? g.cache_read / read : null,
          // Both ends, whichever one was asked for.
          cache_hit_rate_low: read ? g.cache_read_low / read : null,
          cache_hit_rate_high: read ? g.cache_read_high / read : null,
          cost_cache_low_usd: g.cost_cache_low_nano / 1e9,
          cost_cache_high_usd: g.cost_cache_high_nano / 1e9,
        };
      });
      out.sort(byDay ? (a, b) => (a.key < b.key ? 1 : -1) : (a, b) => b.cost_nano - a.cost_nano || b.total_tokens - a.total_tokens);
      return out;
    },

    // Storage for src/dedupe.js.
    async dedupeState() {
      const r = await first("SELECT value FROM settings WHERE key = 'dedupe_state'");
      return r ? JSON.parse(r.value) : null;
    },
    async saveDedupeState(state) {
      await run(
        "INSERT INTO settings (key, value, created_at) VALUES ('dedupe_state', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(state), new Date().toISOString());
    },
    async hoursReceivedSince(received_at) {
      return all('SELECT DISTINCT owner, substr(at, 1, 13) AS hour FROM turns WHERE received_at > ?', received_at);
    },
    // Which of these Antigravity chats have been filed per step, on any day.
    async steppedChats(owner, sessions) {
      return all(`SELECT DISTINCT lane, session_id FROM turns WHERE owner = ? AND session_id IN (SELECT value FROM json_each(?))
                   AND request_id LIKE 'agy-step-%'`, owner, JSON.stringify(sessions));
    },
    async turnHoursOfNewSteps(received_at) {
      return all(`SELECT DISTINCT t.owner, t.at FROM (SELECT DISTINCT owner, session_id FROM turns WHERE received_at > ? AND request_id LIKE 'agy-step-%') s
                    JOIN turns t ON t.owner = s.owner AND t.session_id = s.session_id
                   WHERE t.request_id LIKE 'agy-%' AND t.request_id NOT LIKE 'agy-step-%' AND t.duplicate_of IS NULL`, received_at);
    },
    async requeuedDays() {
      return all("SELECT substr(key, 12) AS item, key, created_at FROM settings WHERE key LIKE 'dedupe_day:%'");
    },
    // Only what this pass read: a day queued again meanwhile has a newer created_at and stays.
    async clearRequeued(list) {
      for (const r of list) await run('DELETE FROM settings WHERE key = ? AND created_at = ?', r.key, r.created_at);
    },
    async dedupeRows(owner, since, until) {
      return all(
        `SELECT id, at, lane, session_id, request_id, provider, model, status, cost_nano, duplicate_of, input_tokens, output_tokens, cache_read_tokens,
                cache_write_5m_tokens + cache_write_1h_tokens AS cache_write,
                input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens AS tokens
           FROM turns WHERE owner = ? AND at >= ? AND at < ?`, owner, since, until);
    },
    async markDuplicateOf(ids, mark) {
      for (let i = 0; i < ids.length; i += 1000) {
        await run('UPDATE turns SET duplicate_of = ? WHERE id IN (SELECT value FROM json_each(?))', mark, JSON.stringify(ids.slice(i, i + 1000)));
      }
    },

    // The OAuth signing secret, minted once into D1 when the Worker has none set.
    // INSERT OR IGNORE then re-read, so two cold starts racing agree on one value.
    async signingSecret() {
      const have = await first("SELECT value FROM settings WHERE key = 'signing_secret'");
      if (have) return have.value;
      const raw = crypto.getRandomValues(new Uint8Array(48));
      const value = btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      await run("INSERT OR IGNORE INTO settings (key, value, created_at) VALUES ('signing_secret', ?, ?)", value, new Date().toISOString());
      return (await first("SELECT value FROM settings WHERE key = 'signing_secret'")).value;
    },

    // Session spend for budgets: per-turn rows summed, or a session rollup row (cumulative usage,
    // request_id 'rollup:...' or status 'session_rollup'), whichever is larger, so the two never double count.
    async sessionSpend(owner, session_id) {
      const row = await first(
        `SELECT COALESCE(SUM(CASE WHEN r = 0 THEN cost_nano END), 0) AS turn_nano,
                COALESCE(SUM(CASE WHEN r = 0 AND e = 1 THEN cost_nano END), 0) AS turn_est_nano,
                COALESCE(SUM(CASE WHEN r = 0 AND e = 1 THEN COALESCE(cost_low_nano, cost_nano) END), 0) AS turn_low_nano,
                COALESCE(SUM(CASE WHEN r = 0 AND e = 1 THEN COALESCE(cost_high_nano, cost_nano) END), 0) AS turn_high_nano,
                COALESCE(MAX(CASE WHEN r = 1 THEN cost_nano END), 0) AS rollup_nano,
                MAX(CASE WHEN r = 1 THEN e END) AS rollup_est,
                COALESCE(MAX(CASE WHEN r = 1 THEN COALESCE(cost_low_nano, cost_nano) END), 0) AS rollup_low_nano,
                COALESCE(MAX(CASE WHEN r = 1 THEN COALESCE(cost_high_nano, cost_nano) END), 0) AS rollup_high_nano,
                COALESCE(SUM(CASE WHEN cost_nano IS NULL THEN 1 ELSE 0 END), 0) AS unpriced,
                COUNT(*) AS turns, MAX(at) AS last_at
           FROM (SELECT cost_nano, cost_low_nano, cost_high_nano, at, (status = 'session_rollup' OR request_id LIKE 'rollup:%') AS r,
                        (accounting = 'estimated' AND status != 'shadow') AS e
                   FROM turns WHERE owner = ? AND session_id = ? AND ${COUNTS_IN_SESSION})`,
        owner, session_id,
      );
      const n = (k) => Number(row?.[k] || 0);
      // The rollup wins only when it is larger; its own accounting state then decides the split.
      const rollup = n('rollup_nano') > n('turn_nano');
      const spent = rollup ? n('rollup_nano') : n('turn_nano');
      const est = rollup ? (n('rollup_est') ? spent : 0) : n('turn_est_nano');
      const low = rollup ? (n('rollup_est') ? n('rollup_low_nano') : 0) : n('turn_low_nano');
      const high = rollup ? (n('rollup_est') ? n('rollup_high_nano') : 0) : n('turn_high_nano');
      return {
        spent_nano: spent, billed_nano: spent - est, estimated_nano: est, estimated_low_nano: low, estimated_high_nano: high,
        unpriced: n('unpriced'), turns: n('turns'), last_at: row?.last_at || null,
      };
    },

    // Who spent it: the session's lanes and clients (busiest first), how many rows ran on a local
    // runtime ($0) and how much was shadow (a free plan's list price, not a bill). Budgets use it to
    // name a session that has no real label and to tell local plan boxes from cloud spend.
    async sessionMeta(owner, session_id) {
      const rows = await all(
        `SELECT lane, client, COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN status = 'local' THEN 1 ELSE 0 END), 0) AS local_n,
                COALESCE(SUM(CASE WHEN status = 'shadow' THEN 1 ELSE 0 END), 0) AS shadow_n,
                COALESCE(SUM(CASE WHEN status = 'shadow' THEN cost_nano ELSE 0 END), 0) AS shadow_nano
           FROM turns WHERE owner = ? AND session_id = ? GROUP BY lane, client ORDER BY n DESC, lane`,
        owner, session_id,
      );
      const sum = (k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
      return {
        lane: rows[0]?.lane || null,
        client: rows[0]?.client || null,
        lanes: [...new Set(rows.map((r) => r.lane))],
        turns: sum('n'), local_turns: sum('local_n'), shadow_turns: sum('shadow_n'), shadow_nano: sum('shadow_nano'),
      };
    },

    async getBudget(owner, session_id) {
      return first('SELECT * FROM budgets WHERE owner = ? AND session_id = ?', owner, session_id);
    },

    async upsertBudget(owner, b, at) {
      await run(
        `INSERT INTO budgets (owner, session_id, label, cap_nano, warn_pct, stop_rule, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, ?)
         ON CONFLICT(owner, session_id) DO UPDATE SET label = COALESCE(excluded.label, label), cap_nano = excluded.cap_nano,
           warn_pct = excluded.warn_pct, stop_rule = COALESCE(excluded.stop_rule, stop_rule),
           state = CASE WHEN state = 'closed' THEN 'ok' ELSE state END, updated_at = excluded.updated_at`,
        owner, b.session_id, b.label || null, b.cap_nano, b.warn_pct, b.stop_rule || null, at, at,
      );
    },

    async saveBudgetState(owner, session_id, s, at) {
      await run(
        `UPDATE budgets SET state = ?, spent_nano = ?, unpriced = ?, checked_at = ?,
           warned_at = COALESCE(?, warned_at), over_at = COALESCE(?, over_at), updated_at = ?
         WHERE owner = ? AND session_id = ?`,
        s.state, s.spent_nano, s.unpriced, at, s.warned_at || null, s.over_at || null, at, owner, session_id,
      );
    },

    async addBudgetEvent(owner, session_id, kind, spent_nano, cap_nano, at) {
      await run('INSERT INTO budget_events (owner, session_id, at, kind, spent_nano, cap_nano) VALUES (?, ?, ?, ?, ?, ?)', owner, session_id, at, kind, spent_nano, cap_nano);
    },

    async listBudgets(owner, { active = true, limit = 100 } = {}) {
      return all(`SELECT * FROM budgets WHERE owner = ? ${active ? "AND state != 'closed'" : ''} ORDER BY updated_at DESC LIMIT ?`, owner, limit);
    },

    async budgetOwners() {
      return (await all("SELECT DISTINCT owner FROM budgets WHERE state != 'closed'")).map((r) => r.owner);
    },

    async pendingBudgetAlerts(limit = 50, owner = null) {
      return all(
        `SELECT e.*, b.label, b.stop_rule FROM budget_events e LEFT JOIN budgets b ON b.owner = e.owner AND b.session_id = e.session_id
          WHERE e.kind = 'over' AND e.notified_at IS NULL${owner ? ' AND e.owner = ?' : ''} ORDER BY e.id LIMIT ?`,
        ...(owner ? [owner, limit] : [limit]),
      );
    },

    async markBudgetAlerts(ids, at) {
      for (const id of ids) await run('UPDATE budget_events SET notified_at = ? WHERE id = ?', at, id);
    },

    // Built: receipts a session left (see builtburned.js). Insert-or-ignore on owner + session +
    // kind + ref, so a hook can re-send every turn and each receipt counts once. Returns, per item,
    // whether it was new.
    async recordReceipts(owner, list) {
      const out = [];
      const at = new Date().toISOString();
      for (const r of list) {
        const res = await run(
          `INSERT INTO receipts (owner, session_id, kind, ref, title, at, source, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner, session_id, kind, ref) DO NOTHING`,
          owner, r.session_id, r.kind, r.ref, r.title || null, r.at, r.source || null, at,
        );
        out.push({ session_id: r.session_id, kind: r.kind, ref: r.ref, new: Number(res?.meta?.changes || 0) > 0 });
      }
      return out;
    },
    async listReceipts(owner, session_id, limit = 200) {
      return all('SELECT session_id, kind, ref, title, at, source FROM receipts WHERE owner = ? AND session_id = ? ORDER BY at DESC, id DESC LIMIT ?', owner, session_id, limit);
    },
    // { session_id: { kind: n } } for the given sessions.
    async receiptCounts(owner, session_ids) {
      if (!session_ids.length) return {};
      const rows = await all(
        `SELECT session_id, kind, COUNT(*) AS n FROM receipts WHERE owner = ? AND session_id IN (${session_ids.map(() => '?').join(', ')}) GROUP BY session_id, kind`,
        owner, ...session_ids,
      );
      const out = {};
      for (const r of rows) (out[r.session_id] ||= {})[r.kind] = r.n;
      return out;
    },

    // With max set, the count check and the insert are one statement, so concurrent calls
    // cannot push an account past its cap. Returns true when the key was stored.
    async createIngestKey(owner, label, keyHash, max = null) {
      if (max === null) {
        await run('INSERT INTO ingest_keys (key_hash, owner, label, created_at) VALUES (?, ?, ?, ?)', keyHash, owner, label, new Date().toISOString());
        return true;
      }
      const r = await run(
        `INSERT INTO ingest_keys (key_hash, owner, label, created_at)
           SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM ingest_keys WHERE owner = ?) < ?`,
        keyHash, owner, label, new Date().toISOString(), owner, max,
      );
      return Number(r?.meta?.changes ?? r?.changes ?? 0) > 0;
    },
    async ingestOwner(keyHash) {
      const r = await first('SELECT owner, label FROM ingest_keys WHERE key_hash = ?', keyHash);
      if (r) await run('UPDATE ingest_keys SET last_used_at = ? WHERE key_hash = ?', new Date().toISOString(), keyHash);
      return r || null;
    },
    async listIngestKeys(owner) {
      return all('SELECT label, created_at, last_used_at, substr(key_hash, 1, 8) AS key_id FROM ingest_keys WHERE owner = ? ORDER BY created_at DESC', owner);
    },
  };
}
