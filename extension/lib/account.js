// "Connect Trckr": the extension signs in to trckr.nougenai.com exactly as Claude and ChatGPT do
// (open client registration, Google sign-in, consent, PKCE) and then calls the same MCP tools:
// trckr_usage, trckr_budgets, trckr_session. Nothing here is new server code; it is a client of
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

  // Everything the popup's account panel shows, in one round of three calls.
  async function snapshot(base, accessToken, fetchImpl, now = new Date()) {
    const [today, week, budgets] = await Promise.all([
      callTool(base, accessToken, 'trckr_usage', { group_by: 'model', since: easternMidnight(now) }, fetchImpl),
      callTool(base, accessToken, 'trckr_usage', { group_by: 'day' }, fetchImpl),
      callTool(base, accessToken, 'trckr_budgets', {}, fetchImpl),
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
    };
  }

  return { pkce, register, authorizeUrl, parseCallback, exchange, refresh, callTool, easternMidnight, snapshot };
});
