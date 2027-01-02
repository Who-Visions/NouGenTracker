'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { choices, pick } = require('./picker.js');

const now = 1e12;
const list = [
  { id: 'a', app: 'claude', mtime: now - 1000 },
  { id: 'laptop-1', app: 'remote', mtime: now - 3600000 },
  { id: 'old', app: 'claude', mtime: now - 48 * 3600000 },
];
const describe = (s) => ({ title: s.id });

test('lists this PC and other machines from the last day, marking the pinned one', () => {
  const groups = choices(list, { ids: ['laptop-1'] }, describe, now);
  assert.deepStrictEqual(groups.map((g) => g.title), [undefined, 'THIS PC', 'OTHER MACHINES']);
  assert.deepStrictEqual(groups[1].options.map((o) => o.key), ['a']);
  assert.strictEqual(groups[2].options[0].selected, true);
});

test('picking changes only the main ticker', () => {
  const views = [{ auto: true }, { auto: true }];
  const viewOf = (s) => ({ ids: [s.id] });
  assert.deepStrictEqual(pick(views, 'a', list, viewOf), [{ ids: ['a'] }, { auto: true }]);
  assert.deepStrictEqual(pick(views, 'all', list, viewOf), [null, { auto: true }]);
  assert.strictEqual(pick(views, 'gone', list, viewOf), views);
});
