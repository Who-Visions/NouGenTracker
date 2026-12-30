'use strict';
// Show another machine's sessions in this ticker:  node remote.js <ssh-host> [all | <session-id-prefix>]
// "all" follows every session touched in the last day. Only session titles, reply ids, model names,
// times and token counts come back; no conversation text leaves the host.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// runs on the remote machine
function follow(want) {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(require('os').homedir(), '.claude', 'projects');
  const since = Date.now() - 24 * 3600 * 1000;
  const offsets = new Map();
  const titles = new Map();
  const list = (dir) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    return items.flatMap((i) => (i.isDirectory() ? list(path.join(dir, i.name)) : [path.join(dir, i.name)]));
  };
  const send = (...m) => process.stdout.write(JSON.stringify(m) + '\n');
  const tick = () => {
    // projects/<project>/<session>.jsonl, subagents under projects/<project>/<session>/
    const files = list(root).filter((f) => f.endsWith('.jsonl')).flatMap((file) => {
      const sid = (path.relative(root, file).split(path.sep)[1] || '').replace('.jsonl', '').slice(0, 8);
      if (!/^[0-9a-f]{8}$/.test(sid)) return [];
      try { return [{ file, sid, st: fs.statSync(file) }]; } catch { return []; }
    });
    // a session counts as recent if any of its files is, and then all of them count (older subagents too)
    const recent = new Set(files.filter((f) => f.st.mtimeMs >= since).map((f) => f.sid));
    for (const { file, sid, st } of files) {
      if (want === 'all' ? !recent.has(sid) : !sid.startsWith(want.slice(0, 8))) continue;
      let from = offsets.get(file) || 0;
      if (from >= st.size) continue;
      const fd = fs.openSync(file, 'r');
      let chunk = 8 << 20;
      while (from < st.size) {
        const buf = Buffer.alloc(Math.min(chunk, st.size - from));
        fs.readSync(fd, buf, 0, buf.length, from);
        const end = buf.lastIndexOf(10);
        if (end < 0) {
          if (from + buf.length >= st.size) break; // half-written last line
          chunk *= 2;
          continue;
        }
        for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
          const titled = line.includes('Title"');
          const human = line.includes('"human"');
          if (!titled && !human && !line.includes('"usage"')) continue;
          try {
            const j = JSON.parse(line);
            const title = j.customTitle || j.aiTitle;
            if (title && titles.get(file) !== title) { titles.set(file, title); send(sid, path.basename(file), { customTitle: title }); }
            // only the time a person typed, never what
            const origin = (j.attachment || j).origin;
            if (human && !j.isSidechain && origin && origin.kind === 'human') send(sid, path.basename(file), { typed: j.timestamp });
            // that a shard was saved or a leg relayed, not what was in it
            const did = (tool, command) => j.message && Array.isArray(j.message.content) && j.message.content.some((b) => b.type === 'tool_use'
              && (tool.test(b.name || '') || command.test((b.input && b.input.command) || '')));
            if (did(/(shards_capture|shards_amend|add_shard|capture_experience|promote_context_to_shard)$/, /\bnougen\s+(add|capture)\b/)) send(sid, path.basename(file), { sharded: j.timestamp });
            if (did(/relay_(create|ack)$/, /(nougen_relay\.cli|nougen\s+relay)\s+(create|ack)\b/)) send(sid, path.basename(file), { relayed: j.timestamp });
            const m = j.message;
            if (m && m.usage && m.id) send(sid, path.basename(file), { timestamp: j.timestamp, message: { id: m.id, model: m.model, usage: m.usage } });
          } catch {}
        }
        from += end + 1;
      }
      fs.closeSync(fd);
      offsets.set(file, from);
    }
  };
  tick();
  setInterval(tick, 3000);
  process.stdout.on('error', () => process.exit()); // the local side went away
}

const [host, want = 'all'] = process.argv.slice(2);
if (!/^[a-z0-9]+$/.test(host || '') || !/^(all|[0-9a-f-]{6,})$/.test(want)) {
  console.error('usage: node remote.js <ssh-host> [all | <session-id-prefix>]');
  process.exit(1);
}

const mirror = path.join(__dirname, 'mirror');
fs.mkdirSync(mirror, { recursive: true });
for (const d of fs.readdirSync(mirror)) if (d.startsWith(host + '-')) fs.rmSync(path.join(mirror, d), { recursive: true, force: true });

const last = new Map(); // file -> time of its newest reply, kept as the file's mtime so "active" means active there

// a Mac's non-login shell may not have node on PATH, so fall back to the usual install path
function connect(node) {
  const ssh = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', host, node, '-'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  process.on('exit', () => ssh.kill());
  ssh.stdin.on('error', () => {});
  ssh.stdin.end(`(${follow})(${JSON.stringify(want)});`);
  let rest = '';
  ssh.stdout.setEncoding('utf8');
  ssh.stdout.on('data', (data) => {
    const lines = (rest + data).split('\n');
    rest = lines.pop();
    const touched = new Set();
    for (const line of lines) {
      const [sid, name, entry] = JSON.parse(line);
      if (!/^[0-9a-f]{8}$/.test(sid)) continue;
      const dir = path.join(mirror, `${host}-${sid}`);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, path.basename(name));
      fs.appendFileSync(file, JSON.stringify(entry) + '\n');
      last.set(file, Math.max(last.get(file) || 0, Date.parse(entry.timestamp || entry.typed || entry.sharded || entry.relayed) || 0));
      touched.add(file);
    }
    for (const file of touched) fs.utimesSync(file, new Date(), new Date(last.get(file)));
  });
  ssh.on('exit', (code) => {
    if (code === 127 && node === 'node') return connect('/usr/local/bin/node');
    console.error(`lost ${host} (ssh exit ${code})`);
    process.exit(1);
  });
}
// started by the ticker: leave when it does, however it goes
if (process.env.TICKER_FEED) process.stdin.on('end', () => process.exit()).resume();
connect('node');
