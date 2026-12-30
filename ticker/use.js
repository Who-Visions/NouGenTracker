'use strict';
// Point the running ticker at any session. It rereads view.json every second.
//   node use.js list               recent Claude Code sessions and Antigravity runs
//   node use.js <id|words> [...]   one or more sessions, by id prefix or title text
//   node use.js <preset>           a saved set from presets.json
//   node use.js all                everything on this machine
const fs = require('fs');
const os = require('os');
const path = require('path');

const VIEW = path.join(__dirname, 'view.json');
const home = os.homedir();

const read = (f, bytes = 200000) => {
  const size = fs.statSync(f).size;
  const fd = fs.openSync(f, 'r');
  const part = (from, n) => { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, from); return b.toString('utf8'); };
  const out = size <= 2 * bytes ? part(0, size) : part(0, bytes) + '\n' + part(size - bytes, bytes);
  fs.closeSync(fd);
  return out.split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
};

const clean = (s) => String(s || '').replace(/<[^>]+>[\s\S]*?<\/[^>]+>|<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function claudeSessions() {
  const root = path.join(home, '.claude', 'projects');
  return fs.readdirSync(root).flatMap((p) => {
    let files = [];
    try { files = fs.readdirSync(path.join(root, p)).filter((f) => f.endsWith('.jsonl')); } catch {}
    return files.map((f) => ({ app: 'claude', id: f.slice(0, -6), file: path.join(root, p, f) }));
  });
}

function agyRuns() {
  return ['antigravity-cli', 'antigravity', 'antigravity-ide'].flatMap((d) => {
    const root = path.join(home, '.gemini', d, 'brain');
    let ids = [];
    try { ids = fs.readdirSync(root); } catch {}
    return ids.map((id) => ({ app: 'agy', id, file: path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl') }))
      .filter((s) => fs.existsSync(s.file));
  });
}

// sessions mirrored from another machine by remote.js
function remoteSessions() {
  const root = path.join(__dirname, 'mirror');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch {}
  return dirs.flatMap((id) => {
    const main = fs.readdirSync(path.join(root, id)).find((f) => f.endsWith('.jsonl') && !f.startsWith('agent-'));
    return main ? [{ app: 'remote', id, file: path.join(root, id, main) }] : [];
  });
}

const sessions = () => [...claudeSessions(), ...agyRuns(), ...remoteSessions()]
  .map((s) => ({ ...s, mtime: fs.statSync(s.file).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);

function describe(s) {
  const lines = read(s.file);
  const titled = lines.filter((l) => l.customTitle || l.aiTitle).pop();
  const first = lines.find((l) => (s.app === 'agy' ? l.type === 'USER_INPUT' : l.type === 'user' && typeof l.message?.content === 'string' && clean(l.message.content)));
  const title = clean(titled ? titled.customTitle || titled.aiTitle : s.app === 'agy' ? first?.content : first?.message.content);
  const start = lines.map((l) => l.timestamp || l.created_at).find(Boolean);
  // a mirrored session is named for its machine: "laptop · work"
  const [host, sid] = s.id.split('-');
  const name = s.app === 'remote' ? `${host} · ${titled ? title : sid}` : title;
  return { title: name.slice(0, 80) || '(untitled)', start };
}

// an agy run's subagents are separate conversations; the parent log names them
function withChildren(s, all) {
  if (s.app !== 'agy') return [s];
  const text = fs.readFileSync(s.file, 'utf8');
  return [s, ...all.filter((o) => o.app === 'agy' && o.id !== s.id && o.mtime >= Date.parse(describe(s).start) && text.includes(o.id))];
}

// a view pinned to these sessions
function viewFor(picked) {
  const info = picked.map(describe);
  return { name: info[0].title.slice(0, 26), since: info.map((d) => d.start).filter(Boolean).sort()[0], ids: [...new Set(picked.map((s) => s.id))] };
}

function main(args) {
  if (!args.length || args[0] === 'list') {
    for (const s of sessions().slice(0, 20)) {
      const d = describe(s);
      console.log(`${s.app.padEnd(6)} ${s.id.slice(0, 8)}  ${new Date(s.mtime).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' })}  ${d.title}`);
    }
    return;
  }
  if (args[0] === 'auto') {
    const count = Math.min(Math.max(Number(args[1]) || 2, 1), 6);
    fs.writeFileSync(VIEW, JSON.stringify(Array.from({ length: count }, () => ({ auto: true })), null, 2) + '\n');
    console.log(`ticker: ${count} that switch on their own`);
    return;
  }
  // "slot 2 <id|words|preset|auto>" changes one ticker and leaves the others alone
  let slot = null;
  if (args[0] === 'slot') { slot = Math.max(Number(args[1]) || 1, 1) - 1; args = args.slice(2); }
  if (args[0] === 'all') { fs.rmSync(VIEW, { force: true }); console.log('ticker: everything on this machine'); return; }
  let presets = {};
  try { presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'presets.json'), 'utf8')); } catch {}
  let view = args[0] === 'auto' ? { auto: true } : args.length === 1 && presets[args[0].toLowerCase()];
  if (!view) {
    const all = sessions();
    const picked = args.flatMap((q) => {
      const want = q.toLowerCase();
      const hit = all.find((s) => s.id.startsWith(want)) || all.find((s) => describe(s).title.toLowerCase().includes(want));
      if (!hit) throw new Error(`no session matches "${q}" (try: node use.js list)`);
      return withChildren(hit, all);
    });
    view = viewFor(picked);
  }
  let out = view;
  if (slot !== null) {
    let cur = [];
    try { cur = [].concat(JSON.parse(fs.readFileSync(VIEW, 'utf8'))); } catch {}
    while (cur.length < slot) cur.push({ auto: true });
    cur[slot] = view;
    out = cur;
  }
  fs.writeFileSync(VIEW, JSON.stringify(out, null, 2) + '\n');
  console.log(view.auto ? 'ticker: switches on its own' : `ticker: ${view.name} (${view.ids.length} transcripts since ${view.since})`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { sessions, describe, withChildren, viewFor };
