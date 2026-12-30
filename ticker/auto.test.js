'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { assign } = require('./auto.js');

const now = 1e9;
const s = (id, agoS) => ({ id, mtime: now - agoS * 1000 });

test('tickers take different sessions, newest first', () => {
  assert.deepStrictEqual(assign([null, null], [s('a', 1), s('b', 5), s('c', 9)], now), ['a', 'b']);
});

test('a working session is kept even when another is newer', () => {
  assert.deepStrictEqual(assign(['b'], [s('a', 1), s('b', 60)], now), ['b']);
});

test('a quiet ticker switches to a newer session nobody shows', () => {
  assert.deepStrictEqual(assign(['a', 'b'], [s('c', 2), s('a', 10), s('b', 600)], now), ['a', 'c']);
});

test('a quiet ticker stays put when nothing newer exists, and pinned sessions are skipped', () => {
  assert.deepStrictEqual(assign(['a'], [s('a', 600), s('b', 900)], now), ['a']);
  assert.deepStrictEqual(assign([null], [s('a', 1), s('b', 5)], now, ['a']), ['b']);
});

test('the main ticker goes to where a person last typed, not to a busier robot', () => {
  const typed = (id, agoS, typedAgoS) => ({ ...s(id, agoS), typed: now - typedAgoS * 1000 });
  const list = [s('robot', 1), typed('old', 5, 300), typed('mine', 30, 20)];
  assert.deepStrictEqual(assign(['old', 'mine'], list, now), ['mine', 'robot']);
  assert.deepStrictEqual(assign(['mine'], [s('robot', 1), typed('mine', 900, 900)], now), ['robot']);
});

test('a running tool call keeps a silent session on screen', () => {
  const list = [s('new', 1), { ...s('build', 600), pending: true }];
  assert.deepStrictEqual(assign(['build'], list, now), ['build']);
});
