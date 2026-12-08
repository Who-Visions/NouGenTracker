import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const T = createRequire(import.meta.url)('../lib/themes.js');

test('three themes, Trckr is the default, unknown names fall back to it', () => {
  assert.deepEqual(Object.keys(T.THEMES), ['trckr', 'mono-violet', 'hardcade']);
  assert.equal(T.DEFAULT, 'trckr');
  assert.equal(T.theme('nope'), T.THEMES.trckr);
  const t = T.THEMES.trckr;
  assert.match(t.good, /^#[0-9a-f]{6}$/);
  assert.ok(parseInt(t.good.slice(3, 5), 16) > parseInt(t.good.slice(1, 3), 16), 'Trckr good is green');
  assert.ok(parseInt(t.bad.slice(1, 3), 16) > parseInt(t.bad.slice(3, 5), 16), 'Trckr bad is red');
  assert.equal(t.accent, '#f2c14e', 'gold accent');
});

test('Mono Violet and Hardcade match the NouGen design tokens', () => {
  // Values copied from Who-Visions/NouGenShards designs/mono-violet/tokens.css.
  assert.equal(T.THEMES['mono-violet'].accent, '#a47bff');
  assert.equal(T.THEMES['mono-violet'].bg, '#0b0911');
  assert.equal(T.THEMES.hardcade.accent, '#b14cff');
  assert.equal(T.THEMES.hardcade.focus, '#00e5ff');
  assert.equal(T.THEMES.hardcade.good, '#b6ff3b');
});

test('every theme sets every variable, and the overlay and popup use only theme variables for colour', () => {
  for (const name of Object.keys(T.THEMES)) {
    const vars = T.cssVars(name);
    for (const k of ['bg', 'surface', 'text', 'muted', 'accent', 'good', 'bad', 'warn', 'border', 'radius']) assert.match(vars, new RegExp(`--t-${k}:`), `${name} ${k}`);
  }
  for (const f of ['popup.html', 'content.js']) {
    const css = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').match(/<style>[\s\S]*?<\/style>/)[0];
    assert.doesNotMatch(css.replace(/rgba\([^)]*\)/g, ''), /#[0-9a-f]{3,6}\b/i, `${f} hard-codes a colour`);
  }
});

test('telemetry tones: spend up is red, down is green; cache warm green, cold red', () => {
  assert.equal(T.spendTone(2, 1), 'bad');
  assert.equal(T.spendTone(1, 2), 'good');
  assert.equal(T.spendTone(1, 1), 'good');
  assert.equal(T.spendTone(null, 1), '');
  assert.equal(T.cacheTone(0.95), 'good');
  assert.equal(T.cacheTone(0.6), 'warn');
  assert.equal(T.cacheTone(0.2), 'bad');
  assert.equal(T.cacheTone(null), '');
});
