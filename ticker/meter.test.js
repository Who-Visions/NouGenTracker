const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Meter, elapsed } = require('./meter.js');

const prices = { providers: [{ provider: 'anthropic', models: [{ model: 'claude-test-1', bands: [{ input: 2, output: 10, cache_read: 0.2, cache_write_5m: 2.5, cache_write_1h: 4 }] }] }] };
const line = (out) => JSON.stringify({ timestamp: '2026-01-01T00:00:10.000Z', message: { id: 'a', model: 'claude-test-1', usage: { input_tokens: 1000000, output_tokens: out, cache_read_input_tokens: 1000000, cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_1h_input_tokens: 1000000, ephemeral_5m_input_tokens: 0 } } } }) + '\n';

test('a reply logged twice is priced once, and half a line waits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticker-'));
  const file = path.join(dir, 's.jsonl');
  const m = new Meter(dir);
  m.setPrices(prices);
  const second = line(1000000);
  fs.writeFileSync(file, line(5) + second.slice(0, 40));
  m.scan(0);
  fs.appendFileSync(file, second.slice(40));
  m.scan(0);
  const t = m.totals([[Date.parse('2026-01-01T00:00:00Z'), null]], Date.parse('2026-01-01T00:00:20Z'));
  assert.strictEqual(t.turns, 1);
  assert.strictEqual(t.usd, 2 + 10 + 0.2 + 4);
  assert.ok(Math.abs(t.saved - (1.8 - 2)) < 1e-9); // 1M read saves 1.80, 1M 1h write costs 2 extra
  assert.strictEqual(t.tokens, 4000000);
  fs.rmSync(dir, { recursive: true });
});

test('paused time does not count', () => {
  assert.strictEqual(elapsed([[0, 1000], [5000, null]], 7000), 3000);
});

test('an agy step is read, effort suffix dropped, priced at google rates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticker-'));
  const logs = path.join(dir, 'brain', 'c1', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const step = { step_index: 1, created_at: '2026-01-01T00:00:10Z', model: 'gemini-test-tiered-high', input_tokens: 1000000, cache_read_tokens: 0, output_tokens: 1000000 };
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify(step) + '\n');
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), JSON.stringify({ ...step, step_index: 2 }) + '\n');
  const m = new Meter(path.join(dir, 'none'), [path.join(dir, 'brain')]);
  m.setPrices({ providers: [{ provider: 'google', models: [{ model: 'gemini-test', bands: [{ input: 1, output: 3 }] }] }] });
  m.scan(0);
  const t = m.totals([[0, null]]);
  assert.strictEqual(t.turns, 1);
  assert.strictEqual(t.usd, 4);
  assert.strictEqual(t.models[0].model, 'gemini-test');
  fs.rmSync(dir, { recursive: true });
});

test('a render is counted once and priced per image', () => {
  const m = new Meter('none');
  const result = (id, model) => ({ type: 'user', timestamp: '2026-01-01T00:00:10Z', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'asset ' + id + ' saved: a.png (10 bytes, ' + model + ', 3:4)' }] }] } });
  m.add(result('art_aa', 'gemini-3-pro-image'));
  m.add(result('art_aa', 'gemini-3-pro-image'));
  m.add({ type: 'GENERIC', source: 'MODEL', created_at: '2026-01-01T00:00:11Z', content: 'Created At: x\nGenerated image is saved at C:\\b\\c.jpg.' }, 'f');
  const t = m.totals([[0, null]]);
  assert.strictEqual(t.usd, 0.134 + 0.0336);
  assert.strictEqual(t.unpriced, 0);
  assert.deepStrictEqual(t.models.map((r) => [r.model, r.images]), [['3-pro-image', 1], ['agy generate_image', 1]]);
});
