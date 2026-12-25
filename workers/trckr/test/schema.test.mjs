import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createD1 } from '../dev/d1shim.mjs';
import { REQUIRED_TABLES, createStore } from '../src/store.js';
import { makeApp } from '../src/worker.js';

const tablesIn = (d1) => d1._db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);

test('REQUIRED_TABLES is exactly the set the migrations create', () => {
  assert.deepEqual([...REQUIRED_TABLES].sort(), tablesIn(createD1()).sort());
});

test('missingTables is empty on a fully migrated database and names a dropped table', async () => {
  const d1 = createD1();
  assert.deepEqual(await createStore(d1).missingTables(), []);
  d1._db.exec('DROP TABLE budgets');
  assert.deepEqual(await createStore(d1).missingTables(), ['budgets']);
});

test('/healthz is 200 when migrated and 503 naming the missing tables when the schema is behind', async () => {
  const env = (db) => ({ DB: db, PUBLIC_BASE_URL: 'https://trckr.test', TRCKR_SIGNING_SECRET: 's' });
  const hz = (db) => makeApp(env(db)).fetch(new Request('https://trckr.test/healthz'), { waitUntil() {} });
  const ok = await hz(createD1());
  assert.equal(ok.status, 200);
  const behind = createD1();
  behind._db.exec('DROP TABLE snapshot_reads; DROP TABLE budgets');
  const bad = await hz(behind);
  assert.equal(bad.status, 503);
  const body = await bad.json();
  assert.deepEqual(body.missing_tables.sort(), ['budgets', 'snapshot_reads']);
  assert.match(body.hint, /migrations apply/);
});
