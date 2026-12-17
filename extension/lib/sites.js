// Runtime discovery of the AI chat on the current tab: which conversation (session) this is,
// which model the page says it is using, and the messages in order. Each site adapter lists
// selectors from most to least specific; the first that finds messages wins. When every
// adapter selector misses, a generic pass looks for role-tagged message nodes.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NouGenTrckrSites = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const ADAPTERS = [
    {
      host: /(^|\.)claude\.ai$/,
      provider: 'anthropic',
      app: 'Claude',
      session: [/\/chat\/([0-9a-f-]{8,})/i, /\/project\/([0-9a-f-]{8,})/i],
      model: ['[data-testid="model-selector-dropdown"]', 'button[aria-label*="model" i]', '[data-testid*="model" i]'],
      user: ['[data-testid="user-message"]', '[data-test-render-count] .font-user-message'],
      assistant: ['.font-claude-response', '[data-is-streaming] .font-claude-message', '.font-claude-message'],
      streaming: '[data-is-streaming="true"]',
    },
    {
      host: /(^|\.)chatgpt\.com$/,
      provider: 'openai',
      app: 'ChatGPT',
      session: [/\/c\/([0-9a-z-]{8,})/i, /\/g\/[^/]+\/c\/([0-9a-z-]{8,})/i],
      model: ['[data-testid="model-switcher-dropdown-button"]', 'button[aria-label*="model" i]'],
      user: ['[data-message-author-role="user"]'],
      assistant: ['[data-message-author-role="assistant"]'],
      streaming: '.result-streaming, [data-testid="stop-button"]',
    },
    {
      host: /(^|\.)gemini\.google\.com$/,
      provider: 'google',
      app: 'Gemini',
      session: [/\/app\/([0-9a-z]{8,})/i, /\/gem\/[^/]+\/([0-9a-z]{8,})/i],
      model: ['[data-test-id="bard-mode-menu-button"]', '.current-mode-title', 'button[aria-label*="model" i]', 'bard-mode-switcher button'],
      user: ['user-query .query-text', 'user-query'],
      assistant: ['model-response message-content', 'model-response'],
      streaming: '.response-container-content .pending, [data-test-id="stop-button"]',
    },
  ];

  function adapterFor(hostname) {
    return ADAPTERS.find((a) => a.host.test(String(hostname || '').toLowerCase())) || null;
  }

  function sessionId(adapter, path) {
    for (const re of (adapter && adapter.session) || []) {
      const m = String(path || '').match(re);
      if (m) return m[1];
    }
    return null; // a new chat has no id until the first reply lands
  }

  const textOf = (el) => (el && (el.innerText || el.textContent) || '').replace(/\s+\n/g, '\n').trim();

  function first(doc, sels) {
    for (const s of sels) {
      try {
        const el = doc.querySelector(s);
        if (el && textOf(el)) return el;
      } catch (_) { /* a selector the engine rejects is skipped */ }
    }
    return null;
  }

  function all(doc, sels) {
    for (const s of sels) {
      try {
        const els = [...doc.querySelectorAll(s)].filter((el) => !el.parentElement || !el.parentElement.closest(s));
        if (els.length) return els;
      } catch (_) { /* skip */ }
    }
    return [];
  }

  function modelLabel(doc, adapter) {
    const el = first(doc, adapter.model);
    if (!el) return null;
    return textOf(el).split('\n')[0].trim().slice(0, 80) || null;
  }

  // Messages in document order: [{ role, text, el }].
  function messages(doc, adapter) {
    let users = all(doc, adapter.user);
    let bots = all(doc, adapter.assistant);
    if (!users.length && !bots.length) {
      users = [...doc.querySelectorAll('[data-message-author-role="user"], [data-role="user"]')];
      bots = [...doc.querySelectorAll('[data-message-author-role="assistant"], [data-role="assistant"]')];
    }
    const tagged = [...users.map((el) => ({ role: 'user', el })), ...bots.map((el) => ({ role: 'assistant', el }))];
    tagged.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      return pos & 4 ? -1 : pos & 2 ? 1 : 0; // 4 = b follows a
    });
    return tagged.map((m) => ({ role: m.role, text: textOf(m.el), el: m.el })).filter((m) => m.text);
  }

  function isStreaming(doc, adapter) {
    try { return !!(adapter.streaming && doc.querySelector(adapter.streaming)); } catch (_) { return false; }
  }

  return { ADAPTERS, adapterFor, sessionId, modelLabel, messages, isStreaming };
});
