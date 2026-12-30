'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { feed, hosts } = require('./feeds.js');

test('starts one hidden feed per named host and stops them on quit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeds-'));
  assert.deepStrictEqual(hosts(dir), []);
  fs.writeFileSync(path.join(dir, 'feeds.json'), '["alpha", "bad host;rm", "beta"]');
  const started = [];
  const stop = feed(dir, (cmd, args, opts) => {
    const child = Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true; } });
    started.push({ host: args[1], opts, child });
    return child;
  });
  assert.deepStrictEqual(started.map((s) => s.host), ['alpha', 'beta']);
  assert.ok(started.every((s) => s.opts.windowsHide));
  stop();
  assert.ok(started.every((s) => s.child.killed));
  fs.rmSync(dir, { recursive: true, force: true });
});
