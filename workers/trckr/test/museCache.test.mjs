import test from 'node:test';
import assert from 'node:assert/strict';
import { needsMuseSplit, splitMuse, estimateMuseCache } from '../src/museCache.js';

const turn = (o = {}) => ({ provider: 'meta', model: 'muse-spark-1.3', session_id: 'backfill-2026-12-09', request_id: 'r2', at: '2026-12-09T15:00:00Z', input_tokens: 600000, cache_read_tokens: 0, output_tokens: 1000, ...o });
const fakeStore = (rows) => ({ async listTurns(_o, q) { return rows.filter((r) => r.session_id === q.session_id && r.at < q.until).sort((a, b) => (a.at < b.at ? 1 : -1)); } });

test('only Muse turns with no cache split and a session qualify', () => {
  assert.equal(needsMuseSplit(turn()), true);
  assert.equal(needsMuseSplit(turn({ cache_read_tokens: 5 })), false);
  assert.equal(needsMuseSplit(turn({ cache_estimated: true })), false);
  assert.equal(needsMuseSplit(turn({ session_id: null })), false);
  assert.equal(needsMuseSplit(turn({ model: 'claude-opus-5-5', provider: 'anthropic' })), false);
  assert.equal(needsMuseSplit(turn({ model: 'meta/muse-spark' })), true);
});

test('the previous prompt becomes the cache read; growth stays input', () => {
  assert.deepEqual(splitMuse(turn(), 550000), { ...turn(), input_tokens: 50000, cache_read_tokens: 550000, cache_estimated: true });
  assert.deepEqual(splitMuse(turn(), 0), turn(), 'first turn of a session is all input');
  assert.deepEqual(splitMuse(turn({ input_tokens: 100 }), 550000), turn({ input_tokens: 100 }), 'a context reset is left alone');
});

test('estimateMuseCache reads the previous turn of the session', async () => {
  const store = fakeStore([
    { session_id: 'backfill-2026-12-09', request_id: 'r1', model: 'muse-spark-1.3', at: '2026-12-09T14:59:00Z', input_tokens: 500000, cache_read_tokens: 0 },
    { session_id: 'other', request_id: 'x', model: 'muse-spark-1.3', at: '2026-12-09T14:59:30Z', input_tokens: 999999, cache_read_tokens: 0 },
  ]);
  const out = await estimateMuseCache(store, 'o', turn());
  assert.equal(out.cache_read_tokens, 500000);
  assert.equal(out.input_tokens, 100000);
  assert.equal(out.cache_estimated, true);
  const first = await estimateMuseCache(fakeStore([]), 'o', turn());
  assert.equal(first.cache_read_tokens, 0);
});

test('an undated replay keeps its stored time, so a later turn is not its predecessor', async () => {
  const s = 'backfill-2026-12-09';
  const store = {
    async listTurns(_o, q) {
      const rows = [
        { session_id: s, request_id: 'r1', model: 'muse-spark-1.3', at: '2026-12-09T14:00:00Z', input_tokens: 100, cache_read_tokens: 0 },
        { session_id: s, request_id: 'r2', model: 'muse-spark-1.3', at: '2026-12-09T14:01:00Z', input_tokens: 50, cache_read_tokens: 100 },
        { session_id: s, request_id: 'r3', model: 'muse-spark-1.3', at: '2026-12-09T14:02:00Z', input_tokens: 250, cache_read_tokens: 0 },
      ];
      return rows.filter((r) => r.session_id === q.session_id && (!q.until || r.at < q.until)).sort((a, b) => (a.at < b.at ? 1 : -1));
    },
  };
  const out = await estimateMuseCache(store, 'o', turn({ request_id: 'r2', at: undefined, input_tokens: 150 }));
  assert.equal(out.cache_read_tokens, 100);
  assert.equal(out.input_tokens, 50);
});

test('a bad timestamp falls back to now instead of throwing', async () => {
  const out = await estimateMuseCache(fakeStore([]), 'o', turn({ at: 'not a date' }));
  assert.equal(out.cache_read_tokens, 0);
});
