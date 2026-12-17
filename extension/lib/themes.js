// Themes for the overlay and popup. Mono Violet and Hardcade are copied from the NouGen design
// tokens (Who-Visions/NouGenShards designs/mono-violet/tokens.css: :root and [data-theme="hardcade"]).
// Trckr is the default: red and green carry telemetry (spend up or down, cache cold or warm),
// gold carries highlights and accents.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NouGenTrckrThemes = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const THEMES = {
    trckr: {
      label: 'Trckr',
      bg: '#0b0c0a', surface: '#141512', raised: '#1d1e1a', text: '#f5f2e8', muted: '#a8a393',
      border: '#34322a', accent: '#f2c14e', focus: '#f2c14e', good: '#35d07f', bad: '#ff4d4d', warn: '#f2c14e',
      radius: '10px', outline: '1px',
    },
    'mono-violet': {
      label: 'Mono Violet',
      bg: '#0b0911', surface: '#171321', raised: '#211a30', text: '#f5f1ff', muted: '#a79cb9',
      border: '#332b43', accent: '#a47bff', focus: '#d2bbff', good: '#4cc38a', bad: '#ff8a8a', warn: '#e6aa3a',
      radius: '12px', outline: '1px',
    },
    hardcade: {
      label: 'Hardcade',
      bg: '#080711', surface: '#151024', raised: '#1f1733', text: '#f8f2ff', muted: '#b9acce',
      border: '#3a2a5c', accent: '#b14cff', focus: '#00e5ff', good: '#b6ff3b', bad: '#ff5c78', warn: '#ffb020',
      radius: '2px', outline: '2px',
    },
  };
  const DEFAULT = 'trckr';
  const KEYS = ['bg', 'surface', 'raised', 'text', 'muted', 'border', 'accent', 'focus', 'good', 'bad', 'warn', 'radius', 'outline'];

  const theme = (name) => THEMES[name] || THEMES[DEFAULT];
  const cssVars = (name) => KEYS.map((k) => `--t-${k}:${theme(name)[k]}`).join(';');

  // Telemetry tone, the same rule everywhere so a colour always means the same thing:
  // spend: above the comparison = up (bad), at or below = down (good).
  // cache rate: >= 80% warm (good), < 50% cold (bad), between = warn.
  function spendTone(value, compare) {
    if (value == null || compare == null) return '';
    return value > compare ? 'bad' : 'good';
  }
  function cacheTone(rate) {
    if (rate == null) return '';
    return rate >= 0.8 ? 'good' : rate < 0.5 ? 'bad' : 'warn';
  }

  return { THEMES, DEFAULT, theme, cssVars, spendTone, cacheTone };
});
