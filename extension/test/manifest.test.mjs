import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FILES, zip } from '../tools/pack.mjs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url));
const m = JSON.parse(read('manifest.json'));

test('manifest asks for the least: storage, Trckr, and the three chat sites', () => {
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.permissions, ['storage']);
  assert.deepEqual(m.host_permissions, ['https://trckr.nougenai.com/*']);
  assert.deepEqual(m.content_scripts[0].matches, ['https://claude.ai/*', 'https://chatgpt.com/*', 'https://gemini.google.com/*']);
  assert.ok(!JSON.stringify(m).includes('<all_urls>'));
});

test('every file the manifest and popup load exists and is packed', () => {
  const loaded = [m.background.service_worker, ...m.content_scripts[0].js, m.action.default_popup, ...Object.values(m.icons)];
  for (const f of loaded) {
    assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), f);
    assert.ok(FILES.includes(f), `${f} is in the Web Store zip`);
  }
  for (const f of read('popup.html').toString().match(/src="([^"]+)"/g).map((s) => s.slice(5, -1))) assert.ok(FILES.includes(f), f);
});

test('the Web Store zip is deterministic and unzips cleanly', () => {
  const entries = FILES.map((name) => ({ name, data: read(name) }));
  const a = zip(entries);
  assert.ok(a.equals(zip(entries)), 'same bytes every run');
  const dir = mkdtempSync(join(tmpdir(), 'trckr-zip-'));
  try {
    writeFileSync(join(dir, 'x.zip'), a);
    const list = execFileSync('unzip', ['-t', join(dir, 'x.zip')]).toString();
    assert.match(list, /No errors detected/);
    for (const f of FILES) assert.ok(list.includes(f), f);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // no unzip on this machine: the byte check above still holds
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
