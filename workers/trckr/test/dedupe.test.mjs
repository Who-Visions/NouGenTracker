import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createD1 } from '../dev/d1shim.mjs';
import { dedupeTurns, laneMachine, markDuplicates } from '../src/dedupe.js';
import { createMcp } from '../src/mcp.js';
import { createStore, partDays } from '../src/store.js';
import { makeApp } from '../src/worker.js';
import { sessionTotal } from './dedupe.helpers.mjs';

const OWNER = 'nougen';
let seq = 0;
// One row straight into turns: these tests are about which rows count, not about pricing.
function put(d1, o = {}) {
  const r = {
    id: `row${++seq}`, owner: OWNER, lane: 'blade1tb-claude-code', session_id: 's1', request_id: `req${seq}`, client: 'claude-code',
    provider: 'anthropic', model: 'claude-opus-5-5', at: '2026-12-05T15:00:00Z', input_tokens: 100, output_tokens: 0, cache_read_tokens: 0,
    status: 'priced', cost_nano: 1e9, received_at: '2026-12-05T15:00:01Z', accounting: 'verified', ...o,
  };
  const k = Object.keys(r);
  d1._db.prepare(`INSERT INTO turns (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...k.map((x) => r[x]));
  return r.id;
}
const daily = (d1, o = {}) => put(d1, { lane: 'blade1tb-dailies-backfill', session_id: 'dailies:blade1tb:2026-12-05', client: 'dailies-backfill-est', at: '2026-12-05T12:00:00Z', accounting: 'estimated', ...o });
const setup = () => { const d1 = createD1(); return { d1, store: createStore(d1) }; };
const total = async (store, q = {}) => (await store.usage(OWNER, { group_by: 'model', ...q })).reduce((s, r) => s + r.cost_usd, 0);
const mcp = (store) => {
  const m = createMcp({ store, tenant: OWNER });
  return { call: async (name, args) => { const r = await m.call(name, args); return { text: r.content[0].text, ...r.structuredContent }; } };
};
const NOW = () => new Date('2026-12-27T12:00:00Z');
const dedupe = (store, o = {}) => dedupeTurns(store, { now: NOW, ...o });

test('a day held as live turns and as a backfilled daily counts once, from the live turns', async () => {
  const { d1, store } = setup();
  put(d1); put(d1); daily(d1, { input_tokens: 200, cost_nano: 2e9 });
  assert.equal(await total(store), 4);                     // the bug: both copies
  await dedupe(store);
  assert.equal(await total(store), 2);
  assert.deepEqual((await store.usage(OWNER, { group_by: 'lane' })).map((r) => r.key), ['blade1tb-claude-code']);
});

test('a daily fuller than the live turns wins, and flips back when the live turns catch up', async () => {
  const { d1, store } = setup();
  put(d1); daily(d1, { input_tokens: 300, cost_nano: 3e9 });
  await dedupe(store);
  assert.equal(await total(store), 3);
  put(d1, { input_tokens: 200, cost_nano: 2e9, received_at: '2026-12-27T12:00:30Z' });
  await dedupe(store, { now: () => new Date('2026-12-27T12:05:00Z') });
  assert.equal(await total(store), 3);
  assert.deepEqual((await store.usage(OWNER, { group_by: 'lane' })).map((r) => r.key), ['blade1tb-claude-code']);
});

test('only the same machine, Eastern day and provider overlap', async () => {
  const { d1, store } = setup();
  put(d1);
  daily(d1, { provider: 'openai', model: 'gpt-5.5' });
  daily(d1, { lane: 'whoart-dailies-backfill' });
  daily(d1, { at: '2026-12-06T12:00:00Z' });
  put(d1, { lane: 'some-campaign' });                      // not a machine's own lane
  await dedupe(store);
  assert.equal(await total(store), 5);
});

test('days split at Eastern midnight, not UTC', async () => {
  const { d1, store } = setup();
  put(d1, { at: '2026-12-06T03:00:00Z' });                 // 10 PM Dec 5 in New York
  daily(d1);
  await dedupe(store);
  assert.equal(await total(store), 1);
});

test('one request under two lane names of one machine counts once', async () => {
  const { d1, store } = setup();
  put(d1, { lane: 'phoebus', request_id: 'msg_1', model: 'claude-opus-5-5[1m]' });
  put(d1, { lane: 'phoebus-claude-code', request_id: 'msg_1' });
  put(d1, { lane: 'whoart-claude-code', request_id: 'msg_1' }); // another machine is another request
  await dedupe(store);
  const lanes = (await store.usage(OWNER, { group_by: 'lane' })).map((r) => r.key).sort();
  assert.deepEqual(lanes, ['phoebus-claude-code', 'whoart-claude-code']);
});

test('one session total under two lanes counts once; differing rows both count', async () => {
  const { d1, store } = setup();
  const s = { session_id: 'session_x', input_tokens: 5000 };
  put(d1, { ...s, lane: 'duet-cloud', model: 'claude-opus-5-5[1m]', request_id: 'total-session_x' });
  put(d1, { ...s, lane: 'duet-cloud-thread', request_id: 'backfill-session_x' });
  put(d1, { ...s, lane: 'duet-heartbeat', input_tokens: 5001, request_id: 'other-session_x' });
  await dedupe(store);
  assert.deepEqual((await store.usage(OWNER, { group_by: 'lane' })).map((r) => r.key).sort(), ['duet-cloud-thread', 'duet-heartbeat']);
});

test('the Xoah daily and its live lane count once', async () => {
  const { d1, store } = setup();
  const m = { provider: 'meta', model: 'muse-spark-1.3' };
  put(d1, { ...m, lane: 'xoah', input_tokens: 10 }); put(d1, { ...m, lane: 'xoah-muse', input_tokens: 100, cost_nano: 3e9 });
  await dedupe(store);
  assert.equal(await total(store), 3);
});

test('Antigravity days come from the daily, including its Claude and GPT models', () => {
  const row = (id, o) => ({ id, session_id: id, request_id: id, provider: 'google', model: 'gemini-3-pro', tokens: 100, cost_nano: 1, ...o });
  const marks = markDuplicates([
    row('live', { lane: 'antigravity', tokens: 500 }),
    row('d1', { lane: 'blade1tb-dailies-backfill' }),
    row('cc', { lane: 'blade1tb-claude-code', provider: 'anthropic', model: 'claude-opus-5-5' }),
    row('d2', { lane: 'blade1tb-dailies-backfill', provider: 'anthropic', model: 'Claude Opus 4.6 (Thinking)', tokens: 900 }),
  ]);
  assert.deepEqual([...marks], [['live', 'daily:blade1tb']]);
});

test('every row stays: no row is deleted, and a session keeps its own spend', async () => {
  const { d1, store } = setup();
  put(d1); daily(d1, { input_tokens: 900, cost_nano: 9e9 });
  await dedupe(store);
  assert.equal(d1._db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 2);
  assert.equal(await total(store), 9);
  assert.equal(await sessionTotal(store, OWNER, 's1'), 1); // the daily won the day, the session still spent $1
  assert.equal((await store.sessionSpend(OWNER, 's1')).spent_nano, 1e9);
  assert.equal((await store.duplicates(OWNER)).cost_usd, 1);
});

test('a session filed twice does not double its budget', async () => {
  const { d1, store } = setup();
  for (const lane of ['duet-cloud', 'duet-cloud-thread']) put(d1, { lane, session_id: 'session_y', request_id: `${lane}-session_y` });
  await dedupe(store);
  assert.equal((await store.sessionSpend(OWNER, 'session_y')).spent_nano, 1e9);
});

test('works through a backlog a few days per run, then only touches days that changed', async () => {
  const { d1, store } = setup();
  for (const d of ['03', '04', '05']) { put(d1, { at: `2026-12-${d}T15:00:00Z` }); daily(d1, { at: `2026-12-${d}T12:00:00Z` }); }
  assert.deepEqual(await dedupe(store, { maxDays: 2 }), { days: 2, changed: 2, pending: 1 });
  assert.deepEqual(await dedupe(store, { maxDays: 2 }), { days: 1, changed: 1, pending: 0 });
  assert.deepEqual(await dedupe(store), { days: 0, changed: 0, pending: 0 });
  assert.equal(await total(store), 3);
});

test('rollups and other tenants are left alone', async () => {
  const { d1, store } = setup();
  put(d1, { status: 'session_rollup', request_id: 'rollup:s9', session_id: 's9' });
  daily(d1);
  put(d1, { owner: 'u_other', lane: 'blade1tb-claude-code' });
  await dedupe(store);
  assert.equal(await total(store), 2);
  assert.equal((await store.usage('u_other')).length, 1);
});

test('lane names map to machines, and the map can be extended', () => {
  assert.equal(laneMachine('kushboygroups-mac-mini-claude-code'), 'phoebus');
  assert.equal(laneMachine('phoebus-sonnet-3'), 'phoebus');
  assert.equal(laneMachine('phoebus-bench'), null);
  assert.equal(laneMachine('newbox-claude-code'), 'newbox');
  assert.equal(laneMachine('odd-lane', { 'odd-lane': 'newbox' }), 'newbox');
});

test('two real turns that happen to match in size both count', async () => {
  const { d1, store } = setup();
  put(d1, { lane: 'lane-a', session_id: 'moved', request_id: 'moved:turn:1' }); put(d1, { lane: 'lane-b', session_id: 'moved', request_id: 'moved:turn:2' });
  await dedupe(store);
  assert.equal(await total(store), 2);
  assert.equal((await store.sessionSpend(OWNER, 'moved')).spent_nano, 2e9);
});

test('a model only the daily saw still counts; one under another spelling does not', async () => {
  const { d1, store } = setup();
  put(d1, { model: 'claude-haiku-5-5', input_tokens: 99000 });
  daily(d1, { model: 'claude-haiku-5.5', input_tokens: 99000 });
  daily(d1, { model: 'claude-opus-5-5', input_tokens: 900, cost_nano: 5e9 });
  await dedupe(store);
  assert.equal(await total(store), 6);
});

test('a turn corrected to another day frees the daily it covered', async () => {
  const { d1, store } = setup();
  const turn = (at) => store.recordTurn(OWNER, { lane: 'blade1tb-claude-code', session_id: 's1', request_id: 'moves' }, {
    turn: { provider: 'anthropic', model: 'claude-opus-5-5', at, input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0, reasoning_tokens: 0 }, status: 'priced', cost_nano: 1e9 });
  const now = () => new Date();
  await turn('2026-12-05T15:00:00Z'); daily(d1, { cost_nano: 2e9 });
  daily(d1, { at: '2026-12-06T12:00:00Z', cost_nano: 4e9 });
  await dedupe(store, { now });
  assert.equal(await total(store), 5);                     // Dec 5 live $1, Dec 6 daily $4
  await turn('2026-12-06T15:00:00Z');
  await dedupe(store, { now });
  assert.equal(await total(store), 3);                     // Dec 5 daily $2, Dec 6 live $1
  assert.deepEqual(await store.requeuedDays(), []);
});

test('a model only the live turns saw still counts when the daily wins', async () => {
  const { d1, store } = setup();
  put(d1, { model: 'claude-haiku-5-5' }); put(d1);
  daily(d1, { input_tokens: 1000, cost_nano: 9e9 });
  await dedupe(store);
  assert.equal(await total(store), 10);
});

test('versions of one family are separate models, each counted from its fuller side', () => {
  const row = (id, model, tokens, d) => ({ id, model, tokens, provider: 'x', session_id: id, request_id: id, lane: d ? 'blade1tb-dailies-backfill' : 'blade1tb-claude-code' });
  const marks = (...rows) => [...markDuplicates(rows)];
  assert.deepEqual(marks(row('l', 'claude-opus-5-5', 1000), row('d1', 'claude-opus-5-5', 300, 1), row('d2', 'claude-opus-5', 500, 1)), [['d1', 'live:blade1tb']]);
  assert.deepEqual(marks(row('l', 'gpt-5.5', 100), row('d', 'gpt-5', 900, 1)), []);
  assert.deepEqual(marks(row('l', 'gpt-5', 1000), row('d', 'gpt-5-mini', 400, 1)), []);
  assert.deepEqual(marks(row('l1', 'claude-haiku-5-5', 1999), row('l2', 'claude-opus-5-5', 1), row('d1', 'claude-haiku-5-5', 1000, 1), row('d2', 'claude-opus-5-5', 1000, 1)),
    [['d1', 'live:blade1tb'], ['l2', 'daily:blade1tb']]);
  assert.deepEqual(marks(row('l1', 'muse-spark', 900), row('l2', 'muse-spark-1.3', 100), row('d', 'muse-spark-1-3', 1000, 1)), [['d', 'live:blade1tb']]);
  assert.deepEqual(marks(row('l', 'claude-haiku-4-5-20251001', 10), row('d', 'claude-haiku-4-5', 10, 1)), [['d', 'live:blade1tb']]);
});

test('the cron marks repeats before it checks budgets', async () => {
  const { d1, store } = setup();
  const alerts = [];
  const app = makeApp({ DB: d1, PUBLIC_BASE_URL: 'https://trckr.test', TRCKR_SIGNING_SECRET: 's', TRCKR_ALERT_URL: 'https://alert.test' }, { store, alertFetch: async (u) => { alerts.push(u); return new Response('{}'); } });
  await store.upsertBudget(OWNER, { session_id: 'session_b', cap_nano: 10e9, warn_pct: 80 }, '2026-12-05T00:00:00Z');
  for (const lane of ['duet-cloud', 'duet-cloud-thread']) put(d1, { lane, session_id: 'session_b', request_id: `${lane}-session_b`, cost_nano: 6e9 });
  await app.scheduled('*/30 * * * *');
  await app.scheduled('*/5 * * * *');
  assert.deepEqual(alerts, []);
  assert.equal((await store.getBudget(OWNER, 'session_b')).spent_nano, 6e9);
});

// Dec 5 from 1 PM to 3 PM Eastern; the daily is stamped at 7 AM.
const AFTERNOON = { since: '2026-12-05T18:00:00Z', until: '2026-12-05T20:00:00Z' };
const WHOLE = { since: '2026-12-05T05:00:00Z', until: '2026-12-06T05:00:00Z' };

for (const [winner, tokens, whole] of [['daily', 1000, 9], ['live', 100, 1]]) {
  test(`part of a day and one lane still show their usage when the ${winner} wins the day`, async () => {
    const { d1, store } = setup();
    put(d1, { at: '2026-12-05T19:00:00Z' });
    daily(d1, { input_tokens: tokens, cost_nano: 9e9 });
    await dedupe(store);
    assert.equal(await total(store, WHOLE), whole);
    assert.equal(await total(store), whole);
    assert.equal(await total(store, AFTERNOON), 1);
    assert.equal(await total(store, { since: '2026-12-05T10:00:00Z' }), 1);          // 5 AM on: holds both stamps, counts one
    assert.equal(await total(store, { until: '2026-12-05T18:00:00Z' }), 0);          // before the turn: nothing timed
    assert.equal(await total(store, { lane: 'blade1tb-claude-code' }), 1);
    assert.equal(await total(store, { lane: 'blade1tb-claude-code', ...AFTERNOON }), 1);
    assert.equal(await total(store, { lane: 'blade1tb-dailies-backfill' }), 9);
    assert.equal((await store.untimedDailies(OWNER, AFTERNOON)).rows, winner === 'daily' ? 1 : 0);
    assert.equal((await store.untimedDailies(OWNER, WHOLE)).rows, 0);
  });
}

test('a rolling window uses live turns on its first day and whole-day marks after it', async () => {
  const { d1, store } = setup();
  for (const day of ['05', '06']) {
    put(d1, { at: `2026-12-${day}T19:00:00Z` });
    daily(d1, { at: `2026-12-${day}T12:00:00Z`, input_tokens: 1000, cost_nano: 9e9 });
  }
  await dedupe(store);
  const rows = await store.usage(OWNER, { group_by: 'day', since: '2026-12-05T18:00:00Z' });
  assert.deepEqual(rows.map((r) => [r.key, r.cost_usd]), [['2026-12-06', 9], ['2026-12-05', 1]]);
});

test('part days are the edges off Eastern midnight, in winter and summer time', () => {
  const now = new Date('2026-12-27T12:00:00Z');
  assert.deepEqual(partDays(WHOLE.since, WHOLE.until, now), []);
  assert.deepEqual(partDays('2026-07-01T04:00:00Z', '2026-07-02T04:00:00Z', now), []);
  assert.deepEqual(partDays(undefined, undefined, now), []);
  assert.deepEqual(partDays(WHOLE.since, '2026-12-28T01:00:00Z', now), []);
  assert.equal(partDays(AFTERNOON.since, AFTERNOON.until, now).length, 1);
  assert.equal(partDays(AFTERNOON.since, '2026-12-07T15:00:00Z', now).length, 2);
});

test('usage says what a lane or a part day leaves to other reports', async () => {
  const { d1, store } = setup();
  put(d1, { at: '2026-12-05T19:00:00Z' });
  daily(d1, { input_tokens: 1000, cost_nano: 9e9 });
  await dedupe(store);
  const { call } = mcp(store);
  const lane = await call('trckr_usage', { lane: 'blade1tb-claude-code', ...WHOLE });
  assert.equal(lane.totals.cost_usd, 1);
  assert.equal(lane.left_out.turns, 0);
  assert.equal(lane.counted_elsewhere.turns, 1);
  const lanePart = await call('trckr_usage', { lane: 'blade1tb-claude-code', ...AFTERNOON });
  assert.equal(lanePart.totals.cost_usd, 1);
  assert.equal(lanePart.counted_elsewhere.turns, 0);                // the all-lane report counts it here too
  const morning = await call('trckr_usage', { lane: 'blade1tb-dailies-backfill', since: '2026-12-05T11:00:00Z', until: '2026-12-05T13:00:00Z' });
  assert.equal(morning.totals.cost_usd, 0);
  assert.equal(morning.untimed.cost_usd, 9);
  const part = await call('trckr_usage', AFTERNOON);
  assert.equal(part.totals.cost_usd, 1);
  assert.equal(part.left_out.turns, 0);
  assert.equal(part.untimed.cost_usd, 9);
  const whole = await call('trckr_usage', WHOLE);
  assert.equal(whole.left_out.turns, 1);
  assert.equal(whole.untimed.rows, 0);
});

test('a copy filed under another session counts once overall and stays in both sessions', async () => {
  const { d1, store } = setup();
  put(d1, { lane: 'phoebus-claude-code', request_id: 'm1', session_id: 'a' });
  for (const lane of ['phoebus', 'phoebus-sonnet']) put(d1, { lane, request_id: 'm1', session_id: 'b' });
  await dedupe(store);
  assert.equal(await total(store), 1);
  for (const s of ['a', 'b']) {
    assert.equal(await sessionTotal(store, OWNER, s), 1);
    assert.equal((await store.sessionSpend(OWNER, s)).spent_nano, 1e9);
  }
});

test('a session whose rows are all repeats answers instead of failing', async () => {
  const { d1, store } = setup();
  put(d1); daily(d1);
  await dedupe(store);
  const { call } = mcp(store);
  const out = await call('trckr_session', { session_id: 'dailies:blade1tb:2026-12-05' });
  assert.equal(out.totals, null);
  assert.equal(out.turns.length, 1);
  assert.match(out.text, /live:blade1tb/);
});

test('one request filed either side of Eastern midnight counts once, whichever row lands first', async () => {
  const before = { lane: 'phoebus-claude-code', at: '2026-11-01T03:59:59Z' };     // 11:59:59 PM EDT Oct 31
  const after = { lane: 'phoebus', at: '2026-11-01T04:00:01Z' };                  // 12:00:01 AM EDT Nov 1
  for (const [one, two] of [[before, after], [after, before]]) {
    const { d1, store } = setup();
    put(d1, { ...one, request_id: 'mid' });
    await dedupe(store);
    assert.equal(await total(store), 1);
    put(d1, { ...two, request_id: 'mid', received_at: '2026-12-27T12:00:00Z' });
    await dedupe(store);
    assert.equal(await total(store), 1);
    assert.equal((await dedupe(store, { now: () => new Date('2026-12-27T14:00:00Z') })).changed, 0);
  }
});

test('a neighbouring day\'s last hour is not weighed against this day\'s daily', async () => {
  const { d1, store } = setup();
  put(d1, { at: '2026-12-05T04:30:00Z' });                                        // 11:30 PM on Dec 4
  put(d1); daily(d1, { input_tokens: 200, cost_nano: 2e9 });
  await dedupe(store);
  assert.equal(await total(store), 3);                                             // Dec 4 live $1, Dec 5 daily $2
});

test('an untimed daily belongs to the session asked for, with or without a lane', async () => {
  const { d1, store } = setup();
  daily(d1, { session_id: 'other', cost_nano: 9e9 });
  await dedupe(store);
  const q = { lane: 'blade1tb-dailies-backfill', since: '2026-12-05T10:00:00Z', until: '2026-12-05T13:00:00Z' };
  assert.equal((await store.untimedDailies(OWNER, { ...q, session_id: 'absent' })).rows, 0);
  assert.equal((await store.untimedDailies(OWNER, { ...q, session_id: 'other' })).cost_usd, 9);
});

const muse = (d1, runtime, day, o = {}) => put(d1, {
  provider: 'meta', model: 'muse-spark', lane: `${runtime}-dailies-backfill`, session_id: `dailies:${runtime}:${day}`,
  request_id: `dailies:${runtime}:${day}:muse-spark`, at: `${day}T12:00:00.000Z`, accounting: 'estimated', ...o,
});

test('the htch-runtime copies of meta-app days stay marked, even after meta-app recounts', async () => {
  const { d1, store } = setup();
  for (const day of ['2026-11-19', '2026-11-25', '2026-11-30']) {
    muse(d1, 'htch-runtime', day, { cost_nano: 5e9 });
    muse(d1, 'meta-app', day, { model: 'muse-spark-1.3', input_tokens: 130 });
  }
  await dedupe(store);
  assert.equal(await total(store), 3);
  muse(d1, 'meta-app', '2026-11-25', { request_id: 'late', input_tokens: 7, received_at: '2026-12-27T11:59:00Z' });
  await dedupe(store);
  assert.equal(await total(store), 4);
});

test('htch-runtime days that are not copies, or have nothing to stand in for them, still count', async () => {
  const { d1, store } = setup();
  for (const day of ['2026-11-18', '2026-12-01', '2026-12-08']) {
    muse(d1, 'htch-runtime', day);
    muse(d1, 'meta-app', day);
  }
  muse(d1, 'htch-runtime', '2026-11-20');
  muse(d1, 'meta-app', '2026-11-20', { input_tokens: 0, cost_nano: 0 });
  muse(d1, 'htch-runtime', '2026-11-22');
  muse(d1, 'meta-app', '2026-11-22', { provider: 'openai', model: 'gpt-5.5' });
  await dedupe(store);
  assert.equal(await total(store), 9);
});

const macDaily = (d1, day, model, o = {}) => put(d1, {
  provider: 'google', model, lane: 'phoebus-dailies-backfill', session_id: `dailies:phoebus:${day}`,
  request_id: `dailies:phoebus:${day}:${model}`, at: `${day}T12:00:00.000Z`, ...o,
});
const old = (d1, day, model, o = {}) => macDaily(d1, day, model, { request_id: `dailies:phoebus:${day}:${model}:est`, cost_nano: 5e9, ...o });

test('Mac dailies replaced by exact Antigravity counts stay marked, even when the day is judged again', async () => {
  const { d1, store } = setup();
  for (const [day, model] of [['2026-05-28', 'gemini-3.5-flash-medium'], ['2026-09-06', 'gemini-3-flash-preview'], ['2026-10-14', 'Claude Opus 5.5 (Low)']]) {
    old(d1, day, model);
    macDaily(d1, day, 'gemini-3-flash-b');
  }
  await dedupe(store);
  assert.equal(await total(store), 3);
  macDaily(d1, '2026-09-06', 'gemini-4-neon', { received_at: '2026-12-27T11:59:00Z' });
  await dedupe(store);
  assert.equal(await total(store), 4);
});

test('Mac dailies that were not replaced, or have no exact count beside them, still count', async () => {
  const { d1, store } = setup();
  old(d1, '2026-05-26', 'gemini-3.5-flash-high');        // held back: the exact count may miss chats
  macDaily(d1, '2026-05-26', 'gemini-3-flash-b');
  old(d1, '2026-09-28', 'gemini-3-flash-preview');       // current, on a day that had another row replaced
  macDaily(d1, '2026-09-28', 'gemini-4-neon');
  old(d1, '2026-09-07', 'gemini-3-flash-preview');       // nothing stands in for it
  macDaily(d1, '2026-09-07', 'gemini-4-neon', { input_tokens: 0, cost_nano: 0 });
  await dedupe(store);
  assert.equal(await total(store), 17);
});

const agy = (d1, id, day, o = {}) => put(d1, {
  lane: 'antigravity', provider: 'google', model: 'gemini-4-neon', session_id: `${id.replace('step-', '').slice(0, 8)}-0000`,
  request_id: `agy-${id}-gemini-4-neon-low`, at: `${day}T15:00:00Z`, ...o,
});

test('an Antigravity chat filed per turn and per step counts once, from its steps, across days', async () => {
  const { d1, store } = setup();
  agy(d1, 'step-c432b9a9-s1', '2026-11-23', { input_tokens: 400 });
  agy(d1, 'step-c432b9a9-s2', '2026-12-18', { input_tokens: 8 });
  agy(d1, 'c432b9a9-t1', '2026-12-18', { input_tokens: 720 });          // ended Dec 18, holds Nov 23 too
  agy(d1, 'c432b9a9-t2', '2026-12-20');                                 // steps only on other days
  agy(d1, '11111111-t1', '2026-12-18'); agy(d1, 'step-22222222-s1', '2026-12-18');   // two other chats
  await dedupe(store);
  assert.equal(await total(store), 4);
});

test('steps that arrive after the day of their turn was judged still replace it', async () => {
  const { d1, store } = setup();
  agy(d1, 'c432b9a9-t1', '2026-12-18');
  await dedupe(store);
  assert.equal(await total(store), 1);
  agy(d1, 'step-c432b9a9-s1', '2026-11-23', { cost_nano: 3e9, received_at: '2026-12-27T12:01:00Z' });
  await dedupe(store, { now: () => new Date('2026-12-27T12:05:00Z') });
  assert.equal(await total(store), 3);
});
