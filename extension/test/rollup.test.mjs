import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const R = createRequire(import.meta.url)('../lib/rollup.js');
const NY = 'America/New_York';

const turn = (at, session, cost, extra = {}) => ({ at, session, index: 0, input_tokens: 0, cache_read_tokens: 900, cache_write_5m_tokens: 100, output_tokens: 50, cost_nano: cost, estimated: true, ...extra });

test('bucket keys follow the wall clock of the chosen time zone', () => {
  const at = '2026-12-07T04:31:05Z'; // 11:31 PM Sunday Dec 6 in New York
  assert.equal(R.bucketKey(at, 'minute', NY), '2026-12-06 23:31');
  assert.equal(R.bucketKey(at, 'hour', NY), '2026-12-06 23:00');
  assert.equal(R.bucketKey(at, 'day', NY), '2026-12-06');
  assert.equal(R.bucketKey(at, 'week', NY), '2026-W49');
  assert.equal(R.bucketKey(at, 'month', NY), '2026-12');
  assert.equal(R.bucketKey(at, 'year', NY), '2026');
  assert.equal(R.bucketKey(at, 'day', 'UTC'), '2026-12-07');
  assert.equal(R.bucketKey(at, 'week', 'UTC'), '2026-W50', 'Monday Dec 7 starts ISO week 50');
});

test('ISO weeks across a year boundary', () => {
  assert.equal(R.isoWeek(2026, 12, 31), '2026-W53');
  assert.equal(R.isoWeek(2027, 1, 3), '2026-W53');
  assert.equal(R.isoWeek(2027, 1, 4), '2027-W01');
  assert.equal(R.isoWeek(2024, 12, 30), '2025-W01');
});

test('roll-ups sum exactly in nano-dollars and count sessions, tokens and cache rate', () => {
  const turns = [
    turn('2026-12-07T04:00:00Z', 'Claude:a', '100000001'),
    turn('2026-12-07T04:00:30Z', 'Claude:a', '200000002', { index: 1 }),
    turn('2026-12-07T05:10:00Z', 'ChatGPT:b', '300000003'),
    turn('2026-12-07T05:20:00Z', 'Gemini:c', null),
  ];
  const minute = R.rollup(turns, 'minute', NY);
  assert.equal(minute.length, 3);
  assert.equal(minute[minute.length - 1].key, '2026-12-06 23:00');
  assert.equal(minute[minute.length - 1].cost_nano, '300000003');
  const day = R.rollup(turns, 'day', NY);
  assert.deepEqual(day.map((r) => r.key), ['2026-12-07', '2026-12-06']);
  assert.equal(day[1].sessions, 1);
  assert.equal(day[0].sessions, 2);
  assert.equal(day[0].unpriced_turns, 1);
  const year = R.rollup(turns, 'year', NY)[0];
  assert.equal(year.cost_nano, '600000006');
  assert.equal(year.turns, 4);
  assert.equal(year.tokens, 4 * 1050);
  assert.equal(year.cache_rate, 0.9);
  assert.equal(year.estimated, true);
  const sessions = R.rollup(turns, 'session', NY);
  assert.deepEqual(sessions.map((r) => r.key), ['Gemini:c', 'ChatGPT:b', 'Claude:a']);
  assert.equal(R.rollup(turns, 'turn', NY).length, 4);
});

test('same turns, any order: same answer', () => {
  const turns = Array.from({ length: 50 }, (_, i) => turn(new Date(Date.UTC(2026, 11, 1) + i * 3_600_000 * 7).toISOString(), `s${i % 4}`, String(1000 + i), { index: i }));
  const shuffled = turns.slice().reverse();
  for (const p of ['session', 'minute', 'hour', 'day', 'week', 'month', 'year']) {
    assert.deepEqual(R.rollup(turns, p, NY), R.rollup(shuffled, p, NY), p);
  }
});

test('current() gives this minute through this year, empty buckets included', () => {
  const now = '2026-12-07T04:31:05Z';
  const cur = R.current([turn('2026-12-07T04:31:00Z', 's', '5'), turn('2026-11-01T12:00:00Z', 's', '7')], now, NY);
  assert.equal(cur.minute.cost_nano, '5');
  assert.equal(cur.day.cost_nano, '5');
  assert.equal(cur.month.cost_nano, '5');
  assert.equal(cur.year.cost_nano, '12');
  const empty = R.current([], now, NY);
  assert.equal(empty.hour.turns, 0);
  assert.equal(empty.hour.cache_rate, null);
});
