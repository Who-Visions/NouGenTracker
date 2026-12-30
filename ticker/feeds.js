'use strict';
// Runs "node remote.js <host> all" for every ssh host named in feeds.json, inside the ticker, with no
// console window. A lost host is retried. No feeds.json: this machine only.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const RETRY_MS = 60 * 1000;

function hosts(dir) {
  try { return [].concat(JSON.parse(fs.readFileSync(path.join(dir, 'feeds.json'), 'utf8'))).filter((h) => /^[a-z0-9]+$/.test(h)); } catch { return []; }
}

// returns the function that stops them
function feed(dir, run = spawn) {
  const live = new Set();
  let stopped = false;
  const start = (host) => {
    if (stopped) return;
    const child = run(process.execPath, [path.join(dir, 'remote.js'), host, 'all'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TICKER_FEED: '1' },
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    live.add(child);
    child.once('exit', () => { live.delete(child); if (!stopped) setTimeout(start, RETRY_MS, host).unref(); });
    child.on('error', () => {});
  };
  hosts(dir).forEach(start);
  return () => { stopped = true; for (const c of live) c.kill(); };
}

module.exports = { feed, hosts };
