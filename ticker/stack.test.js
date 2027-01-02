'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fold } = require('./stack.js');

const t = (extra = {}) => ({ full: 300, ...extra });

test('everything stays open when it fits', () => {
  assert.deepStrictEqual(fold([t(), t()], 850), [false, false]);
});

test('later slots fold until the column fits', () => {
  assert.deepStrictEqual(fold([t(), t(), t(), t()], 850), [false, false, true, true]);
});

test('a ticker opened by hand takes room first; one folded by hand stays folded', () => {
  assert.deepStrictEqual(fold([t(), t(), t(), t({ touched: 9 })], 850), [false, true, true, false]);
  assert.deepStrictEqual(fold([t({ folded: true }), t()], 850), [true, false]);
});
