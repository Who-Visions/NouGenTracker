// NouGen//Trckr extension pricing core. Pure functions, no DOM, no network.
//
// Prices are never typed here: they arrive at runtime from https://trckr.nougenai.com/v1/prices,
// which reads each provider's own page. Model ids, cost math and tier picking are ported from
// workers/trckr/src/pricing/core.js and engine.js; test/parity.test.mjs holds them to the worker.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NouGenTrckrPricing = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const RATE_FIELDS = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];

  // ---- model ids (port of core.js normalizeModel / modelCandidates) ------------------------
  function normalizeModel(raw) {
    let s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    s = s.replace(/\[[^\]]*\]/g, '');
    s = s.replace(/^models\//, '');
    s = s.replace(/\s*\(.*$/, '');
    s = s.replace(/[\s_]+/g, '-');
    s = s.replace(/\./g, '-');
    s = s.replace(/-+/g, '-').replace(/^-|-$/g, '');
    return s;
  }

  function modelCandidates(raw) {
    const exact = normalizeModel(raw);
    const out = [exact];
    const noPrefix = exact.includes('/') ? exact.split('/').pop() : exact;
    out.push(noPrefix);
    const noDate = noPrefix.replace(/-(?:20\d{6}|\d{4}-\d{2}-\d{2})$/, '');
    out.push(noDate);
    out.push(noDate.replace(/-(?:latest|preview|exp)$/, ''));
    return [...new Set(out.filter(Boolean))];
  }

  // ---- exact money math (port of core.js): integer nano-dollars, half-even once -------------
  const SCALE = 1000000n;
  function toMicro(rate) {
    if (rate === null || rate === undefined) return null;
    const [w, f = ''] = String(rate).split('.');
    return BigInt(w) * SCALE + BigInt((f + '000000').slice(0, 6) || '0');
  }
  function divHalfEven(num, den) {
    const q = num / den;
    const r = num % den;
    const twice = r * 2n;
    if (twice > den || (twice === den && q % 2n === 1n)) return q + 1n;
    return q;
  }
  function costNano(tokens, rate) {
    const micro = toMicro(rate);
    if (micro === null) return null;
    return divHalfEven(BigInt(Math.max(0, Math.trunc(tokens || 0))) * micro, 1000n);
  }
  const nanoToUsd = (n) => (n === null || n === undefined ? null : Number(n) / 1e9);

  function fmtUsd(usd) {
    if (usd === null || usd === undefined) return 'unpriced';
    if (usd === 0) return '$0.00';
    if (usd < 0.01) return `$${usd.toFixed(5)}`;
    if (usd < 1) return `$${usd.toFixed(4)}`;
    return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  // ---- token estimate ------------------------------------------------------------------------
  // Consumer chat pages publish no token counts, so text is measured with one fixed rule:
  // CJK/kana/hangul characters count 1 token each, every other run counts ceil(chars / 4).
  // Deterministic: the same text always yields the same count. Every figure built on it is
  // labeled estimated.
  const WIDE = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/g;
  function estimateTokens(text) {
    const s = String(text || '');
    if (!s.trim()) return 0;
    const wide = (s.match(WIDE) || []).length;
    const rest = s.replace(WIDE, '').replace(/\s+/g, ' ').trim().length;
    return wide + Math.ceil(rest / 4);
  }

  // ---- price list from /v1/prices ------------------------------------------------------------
  // providers: [{ provider, models: [{ model, display, aliases?, bands: [...] }] }]
  function flatten(prices) {
    const out = [];
    for (const p of (prices && prices.providers) || []) {
      for (const m of p.models || []) out.push({ ...m, provider: m.provider || p.provider, source_url: p.source_url || null, fetched_at: p.fetched_at || null, checked_at: p.last_seen_at || p.fetched_at || null });
    }
    return out;
  }

  const tokensOf = (s) => normalizeModel(s).split(/[-/]+/).filter(Boolean);
  const isNum = (t) => /^\d+[a-z]?$/.test(t);

  // Resolve a model label as a page shows it ("Opus 5.5", "GPT-5.5 Thinking", "2.5 Pro") to one
  // priced model. Hierarchy, first hit wins:
  //   1. exact id or alias via modelCandidates (same lookup the worker uses)
  //   2. normalized display name equal
  //   3. scored match: every version number in the label must appear in the model, and the
  //      model's version numbers must all appear in the label; score = shared word tokens.
  //      Ties go to the shorter id, then alphabetical: same input, same answer, every time.
  // A label that resolves to nothing stays unpriced. Nothing is guessed.
  function resolveModel(prices, label, providerHint) {
    const all = flatten(prices);
    const pool = providerHint ? all.filter((m) => m.provider === providerHint) : all;
    if (!label || !pool.length) return null;
    for (const c of modelCandidates(label)) {
      const hit = pool.find((m) => m.model === c || (m.aliases || []).includes(c));
      if (hit) return { model: hit, how: 'id' };
    }
    const nl = normalizeModel(label);
    const byDisplay = pool.find((m) => m.display && normalizeModel(m.display) === nl);
    if (byDisplay) return { model: byDisplay, how: 'display' };

    const lt = tokensOf(label);
    const lnums = lt.filter(isNum);
    if (!lnums.length) return null; // "Fast", "Thinking" alone name no version: stay unpriced
    const lwords = new Set(lt.filter((t) => !isNum(t)));
    let best = null;
    for (const m of pool) {
      const mt = [...new Set([...tokensOf(m.model), ...tokensOf(m.display || '')])];
      const mnums = tokensOf(m.model).filter(isNum);
      if (mnums.join('-') !== lnums.join('-')) continue;
      const words = mt.filter((t) => !isNum(t));
      const shared = words.filter((w) => lwords.has(w)).length;
      if (!shared && lwords.size) continue;
      const cand = { m, shared };
      if (
        !best ||
        cand.shared > best.shared ||
        (cand.shared === best.shared && (m.model.length < best.m.model.length || (m.model.length === best.m.model.length && m.model < best.m.model)))
      ) best = cand;
    }
    return best ? { model: best.m, how: 'scored' } : null;
  }

  // Port of engine.js pickBand: dated schedule and prompt-size tier both apply per turn.
  const promptSize = (t) => (t.input_tokens || 0) + (t.cache_read_tokens || 0) + (t.cache_write_5m_tokens || 0) + (t.cache_write_1h_tokens || 0);
  function pickBand(model, turn) {
    const day = String(turn.at || new Date().toISOString()).slice(0, 10);
    const size = promptSize(turn);
    return (model.bands || []).find(
      (b) =>
        (b.valid_from == null || day >= b.valid_from) &&
        (b.valid_until == null || day < b.valid_until) &&
        (b.min_prompt_tokens == null || size >= b.min_prompt_tokens) &&
        (b.max_prompt_tokens == null || size <= b.max_prompt_tokens),
    ) || null;
  }

  const COMPONENTS = [
    ['input_tokens', 'input'],
    ['output_tokens', 'output'],
    ['cache_read_tokens', 'cache_read'],
    ['cache_write_5m_tokens', 'cache_write_5m'],
    ['cache_write_1h_tokens', 'cache_write_1h'],
  ];

  // Cost of one turn at its band. A cache write the page does not price is billed as fresh input
  // (OpenAI and Gemini publish no write premium); any other unpublished rate stays unpriced.
  function priceTurn(model, turn) {
    const band = model ? pickBand(model, turn) : null;
    const cacheBase = promptSize(turn);
    const cache_hit_rate = cacheBase ? (turn.cache_read_tokens || 0) / cacheBase : null;
    if (!band) return { status: 'unpriced', cost_usd: null, cost_nano: null, cache_hit_rate, band: null };
    let total = 0n;
    const unpriced = [];
    for (const [tk, field] of COMPONENTS) {
      const n = turn[tk] || 0;
      if (!n) continue;
      let rate = band[field];
      if ((rate === null || rate === undefined) && field.startsWith('cache_write')) rate = band.input;
      const c = costNano(n, rate);
      if (c === null) { unpriced.push(field); continue; }
      total += c;
    }
    const saved = turn.cache_read_tokens && band.cache_read != null
      ? costNano(turn.cache_read_tokens, band.input) - costNano(turn.cache_read_tokens, band.cache_read)
      : 0n;
    return {
      status: unpriced.length ? 'partial' : 'priced',
      cost_nano: total.toString(),
      cost_usd: nanoToUsd(total),
      cache_savings_usd: nanoToUsd(saved),
      cache_hit_rate,
      unpriced_components: unpriced,
      band,
    };
  }

  // ---- conversation -> turns -----------------------------------------------------------------
  // A chat API call re-sends the whole conversation each turn. Turn k reads every earlier message
  // plus the new user message, and writes the assistant reply. Cache model (estimated, the way the
  // providers' prompt caches bill a stable prefix): the earlier conversation is a cache read when
  // the previous turn ran inside the cache TTL, and the new tail is a cache write. Past the TTL the
  // whole prompt is written again. TTL defaults to 5 minutes, the providers' default cache life.
  function buildTurns(messages, opts = {}) {
    const ttlMs = (opts.ttl_minutes ?? 5) * 60000;
    const turns = [];
    let prefix = 0;
    let lastAt = null;
    let pendingUser = 0;
    for (const msg of messages || []) {
      const tok = msg.tokens ?? estimateTokens(msg.text);
      if (msg.role === 'user') { pendingUser += tok; continue; }
      if (msg.role !== 'assistant') continue;
      const at = msg.at || opts.now || new Date().toISOString();
      const warm = lastAt !== null && new Date(at).getTime() - new Date(lastAt).getTime() <= ttlMs;
      const read = warm ? prefix : 0;
      const write = warm ? pendingUser : prefix + pendingUser;
      turns.push({
        at,
        input_tokens: 0,
        cache_read_tokens: read,
        cache_write_5m_tokens: write,
        cache_write_1h_tokens: 0,
        output_tokens: tok,
        estimated: true,
      });
      prefix += pendingUser + tok;
      pendingUser = 0;
      lastAt = at;
    }
    return turns;
  }

  // Session roll-up: per-turn costs summed exactly, cache rate over every prompt token read.
  function summarize(model, turns) {
    let total = 0n;
    let read = 0;
    let base = 0;
    let unpriced = 0;
    const priced = turns.map((t) => {
      const p = priceTurn(model, t);
      if (p.cost_nano !== null) total += BigInt(p.cost_nano); else unpriced++;
      read += t.cache_read_tokens || 0;
      base += promptSize(t);
      return { ...t, ...p };
    });
    return {
      turns: priced,
      last: priced[priced.length - 1] || null,
      session_cost_usd: model ? nanoToUsd(total) : null,
      session_cache_rate: base ? read / base : null,
      unpriced_turns: unpriced,
      tokens: turns.reduce((a, t) => a + promptSize(t) + (t.output_tokens || 0), 0),
    };
  }

  return {
    RATE_FIELDS, normalizeModel, modelCandidates, toMicro, costNano, nanoToUsd, fmtUsd,
    estimateTokens, flatten, resolveModel, pickBand, promptSize, priceTurn, buildTurns, summarize,
  };
});
