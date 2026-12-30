'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { activity } = require('./follow.js');

test('counts only what a person typed, and notices a running tool and a busy subagent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  const file = path.join(dir, 's.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  const t = (m) => new Date(Date.UTC(2030, 0, 1, 0, m)).toISOString();
  fs.writeFileSync(file,
    line({ type: 'user', origin: { kind: 'human' }, timestamp: t(1) }) +
    line({ type: 'user', origin: { kind: 'task-notification' }, timestamp: t(9) }) +
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x' }] } }));
  const s = { app: 'claude', file, mtime: Date.now() };
  assert.strictEqual(activity(s).typed, Date.parse(t(1)));
  assert.strictEqual(activity(s).pending, true);

  fs.appendFileSync(file,
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } }) +
    line({ type: 'attachment', timestamp: t(3), attachment: { type: 'queued_command', origin: { kind: 'human' } } }));
  fs.mkdirSync(path.join(dir, 's', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 's', 'subagents', 'a.jsonl'), '{}\n');
  const after = activity({ ...s, mtime: Date.now() - 3600000 });
  assert.strictEqual(after.typed, Date.parse(t(3)));
  assert.strictEqual(after.pending, false);
  assert.ok(Date.now() - after.mtime < 60000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('notices a shard save by tool or command, and nothing else', () => {
  const { events } = require('./follow.js');
  const sharded = (f) => events(f).sharded;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-'));
  const file = path.join(dir, 's.jsonl');
  const use = (name, input, m) => JSON.stringify({ type: 'assistant', timestamp: new Date(Date.UTC(2030, 0, 1, 0, m)).toISOString(), message: { content: [{ type: 'tool_use', id: name + m, name, input }] } }) + '\n';
  fs.writeFileSync(file, use('mcp__x__shards_search', {}, 1));
  assert.strictEqual(sharded(file), 0);
  fs.appendFileSync(file, use('mcp__x__shards_capture', {}, 2));
  assert.strictEqual(sharded(file), Date.UTC(2030, 0, 1, 0, 2));
  fs.appendFileSync(file, use('Bash', { command: 'python -m x && nougen add "t"' }, 3));
  assert.strictEqual(sharded(file), Date.UTC(2030, 0, 1, 0, 3));
  assert.strictEqual(events(file).relayed, 0);
  fs.appendFileSync(file, use('mcp__x__relay_open', {}, 4) + use('mcp__x__relay_create', {}, 5));
  assert.strictEqual(events(file).relayed, Date.UTC(2030, 0, 1, 0, 5));
  fs.appendFileSync(file, use('Bash', { command: 'python -m nougen_relay.cli ack abc' }, 6));
  assert.strictEqual(events(file).relayed, Date.UTC(2030, 0, 1, 0, 6));
  fs.rmSync(dir, { recursive: true, force: true });
});
