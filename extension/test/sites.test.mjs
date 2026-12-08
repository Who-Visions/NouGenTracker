// DOM tests for site discovery and the content script, run in jsdom when it is installed
// (npm i --no-save jsdom, or JSDOM_DIR=<dir with node_modules/jsdom>). Skipped otherwise.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

let JSDOM = null;
for (const base of [process.env.JSDOM_DIR, process.cwd()].filter(Boolean)) {
  try { ({ JSDOM } = createRequire(join(base, 'noop.js'))('jsdom')); break; } catch (_) { /* next */ }
}
const skip = JSDOM ? false : 'jsdom not installed (npm install)';
if (!JSDOM && process.env.CI) throw new Error('jsdom is required in CI: the no-chat-text test must not skip');
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

const PAGES = {
  claude: {
    url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b',
    html: `<button data-testid="model-selector-dropdown">Opus 5.5</button>
      <div data-test-render-count><div data-testid="user-message">Write me a haiku about tokens</div></div>
      <div><div class="font-claude-response">Tokens fall like rain, counted one by one at dusk, the bill comes at dawn.</div></div>
      <div data-testid="user-message">Another one</div>
      <div class="font-claude-response">Cache warms the prefix.</div>`,
    session: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', label: 'Opus 5.5', roles: ['user', 'assistant', 'user', 'assistant'],
  },
  chatgpt: {
    url: 'https://chatgpt.com/c/6750a1b2-c3d4-8000-9e8f-a1b2c3d4e5f6',
    html: `<button data-testid="model-switcher-dropdown-button">ChatGPT 5.5 Thinking</button>
      <div data-message-author-role="user">hi</div><div data-message-author-role="assistant">Hello there.</div>`,
    session: '6750a1b2-c3d4-8000-9e8f-a1b2c3d4e5f6', label: 'ChatGPT 5.5 Thinking', roles: ['user', 'assistant'],
  },
  gemini: {
    url: 'https://gemini.google.com/app/3a9c1f0e2b7d4c55',
    html: `<button data-test-id="bard-mode-menu-button">2.5 Pro</button>
      <user-query><div class="query-text">what is cache</div></user-query>
      <model-response><message-content>A cache keeps recent work close.</message-content></model-response>`,
    session: '3a9c1f0e2b7d4c55', label: '2.5 Pro', roles: ['user', 'assistant'],
  },
};

function page(name) {
  const p = PAGES[name];
  const dom = new JSDOM(`<!doctype html><html><body>${p.html}</body></html>`, { url: p.url, runScripts: 'outside-only' });
  return { dom, p };
}

test('each site reveals its session, model label and messages in order', { skip }, () => {
  const require = createRequire(import.meta.url);
  const S = require('../lib/sites.js');
  for (const name of Object.keys(PAGES)) {
    const { dom, p } = page(name);
    const doc = dom.window.document;
    const a = S.adapterFor(new URL(p.url).hostname);
    assert.ok(a, name);
    assert.equal(S.sessionId(a, new URL(p.url).pathname), p.session, name);
    assert.equal(S.modelLabel(doc, a), p.label, name);
    assert.deepEqual(S.messages(doc, a).map((m) => m.role), p.roles, name);
  }
  assert.equal(S.adapterFor('example.com'), null);
  assert.equal(S.sessionId(S.adapterFor('claude.ai'), '/new'), null);
});

test('content script draws the overlay and stores numbers only, never chat text', { skip }, async () => {
  const { dom } = page('claude');
  const w = dom.window;
  const store = {};
  const sent = [];
  const prices = { providers: [{ provider: 'anthropic', source_url: 'https://platform.claude.com/docs/en/about-claude/pricing.md', fetched_at: '2026-12-07T04:00:00Z', models: [
    { model: 'claude-opus-5-5', display: 'Claude Opus 5.5', bands: [{ input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 }] },
  ] }] };
  w.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) { sent.push(msg); cb(msg.type === 'prices' ? { prices } : { ok: true }); },
    },
    storage: {
      local: {
        async get(k) { return typeof k === 'string' ? { [k]: store[k] } : {}; },
        async set(o) { Object.assign(store, o); },
      },
      onChanged: { addListener() {} },
    },
  };
  let shadowRoot = null;
  const orig = w.HTMLElement.prototype.attachShadow;
  w.HTMLElement.prototype.attachShadow = function (o) { shadowRoot = orig.call(this, { ...o, mode: 'open' }); return shadowRoot; };
  for (const f of JSON.parse(src('manifest.json')).content_scripts[0].js) w.eval(src(f)); // the manifest's own load order
  try {
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  await tick(1100); // first scan: both replies already on the page are history
  // A new turn arrives live.
  const doc = w.document;
  doc.body.insertAdjacentHTML('beforeend', '<div data-testid="user-message">Third question here</div><div class="font-claude-response">Third answer, streaming done.</div>');
  // Final once its text is unchanged across two scans; poll for it (scans run about every 2 s).
  for (let i = 0; i < 40 && !sent.some((m) => m.type === 'turns'); i++) await tick(250);
  const overlay = shadowRoot.querySelector('.body').textContent;
  assert.match(overlay, /Claude Opus 5\.5/);
  assert.match(overlay, /estimated/);
  assert.match(overlay, /\$0\.\d+/);
  const turns = sent.filter((m) => m.type === 'turns').flatMap((m) => m.turns);
  assert.equal(turns.length, 1, 'only the live turn goes to the ledger, once');
  const t = turns[0];
  assert.equal(t.model, 'claude-opus-5-5');
  assert.equal(t.session, 'Claude:0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b');
  assert.ok(t.cost_nano && BigInt(t.cost_nano) > 0n);
  assert.equal(t.price_source, 'https://platform.claude.com/docs/en/about-claude/pricing.md');
  const everything = JSON.stringify({ turns, store });
  for (const words of ['haiku', 'Third question', 'Third answer', 'Cache warms', 'Another one']) {
    assert.ok(!everything.includes(words), `"${words}" must never be stored or sent`);
  }
  } finally {
    w.close(); // stops the content script's timers
  }
});
