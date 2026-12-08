// "Connect Trckr": the extension signs in to trckr.nougenai.com exactly as Claude and ChatGPT do
// (open client registration, Google sign-in, consent, PKCE) and then calls the same MCP tools:
// trckr_usage, trckr_budgets, trckr_built_burned, trckr_session. Nothing here is new server code; it is a client of
// workers/trckr. Pure helpers take fetch and storage as arguments so the tests can run them
// against the worker in-process.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NouGenTrckrAccount = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function pkce() {
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    return { verifier, challenge };
  }

  // One registration per redirect URI, kept so the consent screen shows one stable app.
  async function register(base, redirectUri, fetchImpl) {
    const r = await fetchImpl(`${base}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'NouGen Trckr extension', redirect_uris: [redirectUri] }),
    });
    if (!r.ok) throw new Error(`register failed: HTTP ${r.status}`);
    return (await r.json()).client_id;
  }

  function authorizeUrl(base, { clientId, redirectUri, challenge, state }) {
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state });
    return `${base}/authorize?${q}`;
  }

  // The redirect the sign-in ends on: returns the code, or throws on a state mismatch or error.
  function parseCallback(url, state) {
    const u = new URL(url);
    if (u.searchParams.get('error')) throw new Error(`sign-in declined: ${u.searchParams.get('error')}`);
    if (u.searchParams.get('state') !== state) throw new Error('sign-in state did not match');
    const code = u.searchParams.get('code');
    if (!code) throw new Error('sign-in returned no code');
    return code;
  }

  async function tokenRequest(base, form, fetchImpl) {
    const r = await fetchImpl(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    if (!r.ok) throw new Error(`token request failed: HTTP ${r.status}`);
    const t = await r.json();
    return { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000 - 60000 };
  }

  const exchange = (base, { code, verifier, redirectUri }, fetchImpl) =>
    tokenRequest(base, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, fetchImpl);
  const refresh = (base, refreshToken, fetchImpl) => tokenRequest(base, { grant_type: 'refresh_token', refresh_token: refreshToken }, fetchImpl);

  let rpcId = 0;
  async function callTool(base, accessToken, name, args, fetchImpl) {
    const r = await fetchImpl(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args || {} } }),
    });
    if (r.status === 401) { const e = new Error('signed out'); e.code = 401; throw e; }
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
    const msg = await r.json();
    if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
    if (msg.result && msg.result.isError) throw new Error(`${name}: ${msg.result.content?.[0]?.text || 'error'}`);
    return msg.result.structuredContent;
  }

  // Midnight Eastern today, as an ISO instant: Trckr groups days in Eastern time.
  function easternMidnight(now = new Date()) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', minute: '2-digit', second: '2-digit' });
    const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
    const sinceMidnight = ((+p.hour * 60 + +p.minute) * 60 + +p.second) * 1000 + now.getMilliseconds();
    return new Date(now.getTime() - sinceMidnight).toISOString();
  }

  // Bill style for the built vs burned row: cents, or the precise figure under a cent.
  const bill = (v) => (v >= 0.01 ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : v > 0 ? `$${v.toFixed(5)}` : '$0.00');

  // The latest few sessions as "<label>: $X burned, N built" (trckr_built_burned, last 7 days).
  function builtBurnedRows(top, n = 3) {
    return ((top && top.sessions) || []).slice(0, n).map((x) => ({
      session_id: x.session_id,
      label: x.label || x.session_id,
      burned_usd: x.burned.usd,
      built: x.built.total,
      last_at: x.last_at || null,
      line: `${x.label || x.session_id}: ${bill(x.burned.usd)} burned, ${x.built.total} built`,
    }));
  }

  // Everything the popup's account panel shows, in one round of four calls. Built vs burned is
  // optional: a server without it still fills the rest of the panel.
  async function snapshot(base, accessToken, fetchImpl, now = new Date()) {
    const [today, week, budgets, built, day] = await Promise.all([
      callTool(base, accessToken, 'trckr_usage', { group_by: 'model', since: easternMidnight(now) }, fetchImpl),
      callTool(base, accessToken, 'trckr_usage', { group_by: 'day' }, fetchImpl),
      callTool(base, accessToken, 'trckr_budgets', {}, fetchImpl),
      callTool(base, accessToken, 'trckr_built_burned', { limit: 3 }, fetchImpl).catch((e) => { if (e.code === 401) throw e; return null; }),
      // The 24h history tab, filled on open; the other windows load when their tab is picked.
      history(base, accessToken, '24h', fetchImpl).catch((e) => { if (e.code === 401) throw e; return null; }),
    ]);
    // Cache rate over the whole window, from the token sums Trckr returns per row.
    const hit = (rows) => {
      let read = 0, prompt = 0;
      for (const r of rows || []) { read += r.cache_read || 0; prompt += (r.input || 0) + (r.cache_read || 0) + (r.cache_write || 0); }
      return prompt ? read / prompt : null;
    };
    // Billed dollars vs a free plan's shadow price (list rate on a $0 plan), summed from the rows.
    // actual splits into billed (provider-reported) and estimated (counted locally), with its range.
    const split = (rows) => {
      let actual = 0, shadow = 0, billed = 0, est = 0, low = 0, high = 0;
      for (const r of rows || []) {
        const sh = r.shadow_cost_usd || 0;
        const act = r.actual_cost_usd ?? ((r.cost_usd || 0) - sh);
        shadow += sh; actual += act;
        est += r.estimated_cost_usd || 0; low += r.estimated_low_usd || 0; high += r.estimated_high_usd || 0;
        billed += r.billed_cost_usd ?? (act - (r.estimated_cost_usd || 0));
      }
      return { actual_cost_usd: actual, shadow_cost_usd: shadow, billed_cost_usd: billed, estimated_cost_usd: est, estimated_low_usd: low, estimated_high_usd: high };
    };
    const all = budgets.budgets || [];
    return {
      at: now.toISOString(),
      today: { ...today.totals, ...split(today.rows), cache_rate: hit(today.rows), models: (today.rows || []).slice(0, 4), more_models: (today.rows || []).slice(4).length },
      week: { ...week.totals, cache_rate: hit(week.rows), days: week.rows || [] },
      budgets: all.slice(0, 6),
      budget_count: all.length,
      budgets_over: all.filter((b) => b.state === 'over').length,
      built_burned: builtBurnedRows(built),
      history: day ? { '24h': day } : {},
    };
  }

  // Spend history for one window (24h, 7d, 30d, 1y) from trckr_history. The fleet reads its committed
  // dailies; a long window on a cold cache comes back in pages (next_since), so ask again until done.
  const HISTORY_WINDOWS = ['24h', '7d', '30d', '1y'];
  async function history(base, accessToken, window, fetchImpl, maxCalls = 15) {
    let h = null;
    for (let i = 0; i < maxCalls; i++) {
      h = await callTool(base, accessToken, 'trckr_history', { window }, fetchImpl);
      if (!h || !h.next_since) break;
    }
    return h;
  }

  // What the popup's history tab shows, as plain values: tiles, top rows and the small print.
  const money = (v) => (v == null ? 'n/a' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const pctOf = (v) => (v == null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const big = (n) => {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(v);
  };
  // Every number for a window, one row each: tokens and dollars per part, then the totals.
  function breakdownRows(b, calls) {
    if (!b) return [];
    const n = (v) => (v == null ? 'n/a' : Number(v).toLocaleString('en-US'));
    const usd = (v) => (v == null ? 'in total' : money(v));
    const rows = [
      { label: 'Calls', tokens: n(calls), usd: '' },
      { label: 'Input', tokens: n(b.input.tokens), usd: usd(b.input.usd) },
      { label: 'Cache read', tokens: n(b.cache_read.tokens), usd: usd(b.cache_read.usd) },
      { label: 'Cache write', tokens: n(b.cache_write.tokens), usd: usd(b.cache_write.usd) },
      { label: 'Output', tokens: n(b.output.tokens), usd: usd(b.output.usd) },
    ];
    if (b.reasoning_tokens) rows.push({ label: 'Reasoning (billed as output)', tokens: n(b.reasoning_tokens), usd: '' });
    rows.push(
      { label: 'Total', tokens: n(b.total_tokens), usd: money(b.cost_with_cache_usd), strong: true },
      { label: 'Cost with no cache', tokens: '', usd: money(b.cost_no_cache_usd), tone: 'bad' },
      { label: 'Cost with cache', tokens: '', usd: money(b.cost_with_cache_usd), tone: 'gold' },
      { label: 'Saved by cache', tokens: b.saved_pct == null ? '' : pctOf(b.saved_pct), usd: money(b.saved_usd), tone: 'good' },
    );
    return rows;
  }

  function historyView(h) {
    if (!h) return null;
    const exact = h.confidence == null ? 'n/a' : pctOf(h.confidence);
    const small = [
      `Source: ${h.source === 'dailies' ? 'NouGen fleet dailies' : 'your Trckr turns'}, ${h.since} to ${h.until}.`,
      `${h.days_covered} of ${h.days_expected} days covered${h.days_missing ? `, ${h.days_missing} missing` : ''}${h.days_unread ? `, ${h.days_unread} still loading` : ''}.`,
      h.source === 'dailies' ? `Tokens ${exact} counted exactly. The rest are Antigravity calls sized from their transcripts (characters / 4), counted in every total.` : `${exact} of turns provider-reported.`,
    ];
    return {
      window: h.window,
      source: h.source,
      tiles: [
        { label: 'List-price spend', value: money(h.list_cost_usd), tone: 'gold' },
        { label: 'With no cache', value: money(h.no_cache_cost_usd), tone: 'bad' },
        { label: 'Cache saved', value: money(h.savings_usd), sub: pctOf(h.savings_pct), tone: 'good' },
        { label: 'Cache rate', value: pctOf(h.cache_rate), rate: h.cache_rate },
        { label: 'Tokens', value: big(h.tokens), sub: `${exact} exact` },
        { label: 'Invocations', value: Number(h.invocations || 0).toLocaleString('en-US'), sub: `${h.machines_covered} machine${h.machines_covered === 1 ? '' : 's'}` },
      ],
      machines: (h.machines || []).slice(0, 4).map((m) => ({ name: m.machine, cost: money(m.list_cost_usd), days: m.days_covered, missing: m.days_missing || 0 })),
      models: (h.models || []).slice(0, 4).map((m) => ({ name: m.model, cost: money(m.list_cost_usd) })),
      breakdown: breakdownRows(h.breakdown, h.invocations).concat(h.source === 'dailies' && h.estimated_tokens != null
        ? [{ label: 'Exact / Antigravity, from transcript size', tokens: `${Number(h.exact_tokens || 0).toLocaleString('en-US')} / ${Number(h.estimated_tokens).toLocaleString('en-US')}`, usd: '' }]
        : []),
      small,
      partial: !!h.next_since,
    };
  }

  // Which browser this is, for a hook key's label ("Edge extension"). Brave hides in the UA, so it is
  // checked by its own navigator flag first.
  function browserName(nav) {
    const n = nav || (typeof navigator !== 'undefined' ? navigator : {});
    if (n.brave) return 'Brave';
    const brands = ((n.userAgentData && n.userAgentData.brands) || []).map((b) => b.brand);
    const ua = String(n.userAgent || '');
    if (brands.includes('Microsoft Edge') || / Edg\//.test(ua)) return 'Edge';
    if (brands.includes('Opera') || / OPR\//.test(ua)) return 'Opera';
    if (brands.includes('Google Chrome') || / Chrome\//.test(ua)) return 'Chrome';
    return 'Browser';
  }

  // Mint a hook key for this account (shown once; Trckr keeps only its hash).
  async function hookKey(base, accessToken, browser, fetchImpl) {
    const out = await callTool(base, accessToken, 'trckr_ingest_key', { label: `${browser} extension` }, fetchImpl);
    if (!out || !String(out.key || '').startsWith('trk_')) throw new Error('Trckr did not return a key');
    return { key: out.key, label: out.label };
  }

  return { pkce, register, authorizeUrl, parseCallback, exchange, refresh, callTool, easternMidnight, snapshot, builtBurnedRows, browserName, hookKey, HISTORY_WINDOWS, history, historyView, breakdownRows };
});
