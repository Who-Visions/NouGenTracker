'use strict';
// What a session log says about following it: when a person last typed there, whether a tool
// call is still running, and when anything (subagents too) last wrote. Reads only new bytes.
const fs = require('fs');
const path = require('path');

const RECENT = 24 * 60 * 60 * 1000;
const seen = new Map(); // file -> { from, typed, sharded, relayed, open }
const SHARD_TOOL = /(shards_capture|shards_amend|add_shard|capture_experience|promote_context_to_shard)$/;
const sharding = (b) => SHARD_TOOL.test(b.name || '') || /\bnougen\s+(add|capture)\b/.test(b.input?.command || '');
// filing or taking a relay leg; reading the board does not count
const relaying = (b) => /relay_(create|ack)$/.test(b.name || '') || /(nougen_relay\.cli|nougen\s+relay)\s+(create|ack)\b/.test(b.input?.command || '');

function note(state, line) {
  let j;
  try { j = JSON.parse(line); } catch { return; }
  const a = j.attachment;
  const typed = j.typed // mirrored from another machine by remote.js
    || (j.type === 'user' && j.origin?.kind === 'human' && !j.isSidechain && j.timestamp)
    || (a?.type === 'queued_command' && a.origin?.kind === 'human' && j.timestamp);
  if (typed) state.typed = Math.max(state.typed, Date.parse(typed) || 0);
  if (j.sharded) state.sharded = Math.max(state.sharded, Date.parse(j.sharded) || 0);
  if (j.relayed) state.relayed = Math.max(state.relayed, Date.parse(j.relayed) || 0);
  const content = j.message?.content;
  if (!j.isSidechain && Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'tool_use') state.open.add(b.id);
      if (b.type === 'tool_use' && sharding(b)) state.sharded = Math.max(state.sharded, Date.parse(j.timestamp) || 0);
      if (b.type === 'tool_use' && relaying(b)) state.relayed = Math.max(state.relayed, Date.parse(j.timestamp) || 0);
      if (b.type === 'tool_result') state.open.delete(b.tool_use_id);
    }
  }
}

function read(file) {
  let state = seen.get(file);
  const size = fs.statSync(file).size;
  if (!state || size < state.from) seen.set(file, (state = { from: 0, typed: 0, sharded: 0, relayed: 0, open: new Set() }));
  if (size === state.from) return state;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size - state.from);
  fs.readSync(fd, buf, 0, buf.length, state.from);
  fs.closeSync(fd);
  const end = buf.lastIndexOf(10); // a half-written last line waits for next time
  if (end < 0) return state;
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) note(state, line);
  state.from += end + 1;
  return state;
}

// newest write among a session's subagent logs (or the other files of a mirrored session)
function newest(dir) {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  return items.reduce((max, i) => {
    const p = path.join(dir, i.name);
    if (i.isDirectory()) return Math.max(max, newest(p));
    return i.name.endsWith('.jsonl') ? Math.max(max, fs.statSync(p).mtimeMs) : max;
  }, 0);
}

// adds typed/pending to a session and moves mtime up to its busiest file
function activity(s, now = Date.now()) {
  if (s.app === 'agy' || now - s.mtime > RECENT) return s; // agy prompts can't be told from an agent's
  try {
    const { typed, open } = read(s.file);
    const dir = s.app === 'remote' ? path.dirname(s.file) : s.file.replace(/\.jsonl$/, '');
    return { ...s, typed, pending: open.size > 0, mtime: Math.max(s.mtime, newest(dir)) };
  } catch {
    return s;
  }
}

// when this session log last saved a shard and last relayed
function events(file) {
  try { const { sharded, relayed } = read(file); return { sharded, relayed }; } catch { return { sharded: 0, relayed: 0 }; }
}

module.exports = { activity, events };
