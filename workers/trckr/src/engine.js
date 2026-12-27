// Per-turn cost engine. A turn is one model request: the unit every provider bills.
//
// Because a turn knows its own size and time, it gets priced the way the provider bills it:
// the prompt-size tier ("prompts > 200k"), the dated schedule ("starting December 1"), and the
// cache write TTL are all applied per request. Daily aggregates can't do that; per turn can.
import { costNano, modelCandidates, nanoToUsd, normalizeModel } from './pricing/core.js';
import { GOOGLE_CLOUD } from './pricing/googleCloud.js';
import { OPENAI_RETIRED } from './pricing/openaiRetired.js';
import { servedAs } from './pricing/servedNames.js';
import { SOURCES } from './pricing/pool.js';
import { splitRange } from './cacheRange.js';

// Self-hosted runtimes: the tokens are real, the API bill is zero.
export const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'lm-studio', 'llama.cpp', 'llamacpp', 'vllm', 'local', 'mlx', 'gemma-local']);

const FIRST_PARTY = ['anthropic', 'openai', 'google', 'openrouter', 'huggingface', 'meta'];
const PROVIDER_ALIASES = { hf: 'huggingface', 'hugging-face': 'huggingface', claude: 'anthropic', gemini: 'google', vertex: 'google', codex: 'openai', chatgpt: 'openai', 'meta-app': 'meta', 'meta-ai': 'meta', muse: 'meta', 'muse-spark': 'meta' };

// A turn's time picks the dated price, so an unreadable one is an error the caller sees, never a guess.
function isoAt(v) {
  if (!v) return new Date().toISOString();
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new TypeError(`at is not a valid date: ${String(v).slice(0, 40)}`);
  return d.toISOString();
}

export function normalizeTurn(t) {
  const n = (v) => Math.max(0, Math.trunc(Number(v) || 0));
  const provider = String(t.provider || '').toLowerCase().trim();
  const split = splitRange(n(t.input_tokens), n(t.cache_read_tokens), t);
  return {
    provider: PROVIDER_ALIASES[provider] || provider || null,
    model: String(t.model || '').trim(),
    at: isoAt(t.at),
    ...split,
    output_tokens: n(t.output_tokens),
    cache_write_5m_tokens: n(t.cache_write_5m_tokens ?? t.cache_write_tokens),
    cache_write_1h_tokens: n(t.cache_write_1h_tokens),
    reasoning_tokens: n(t.reasoning_tokens),
    // Whether the cache split was computed by the sender (re-read pattern) rather than
    // measured from the provider. The rates are still the live published ones; only the
    // split is labelled, never the price. Accepts the D1 integer form (0/1) as well as
    // the JSON boolean, so a re-price of a stored row keeps the flag.
    // A range with two different ends is an estimate whatever the sender says.
    cache_estimated: t.cache_estimated === true || t.cache_estimated === 1 || split.cache_read_low_tokens !== split.cache_read_high_tokens,
    // The billing plan the lane runs on. A free plan ("meta-free") bills $0; Trckr still prices the
    // turn at list price as its shadow cost, labeled as such.
    plan: t.plan ? String(t.plan).toLowerCase().trim().slice(0, 40) : null,
    // Session totals summed over many requests: tiers are per request, so price at the base tier.
    rollup: t.rollup === true,
    // Which page read to price from, when it is not the read at the turn (re-pricing a turn whose
    // read did not list the model). Price bands are still chosen by the turn's own date.
    snapshot_at: t.snapshot_at ? isoAt(t.snapshot_at) : null,
  };
}

// Size the provider tiers on: everything the model read this turn.
export const promptSize = (t) => t.input_tokens + t.cache_read_tokens + t.cache_write_5m_tokens + t.cache_write_1h_tokens;

function pickBand(model, t) {
  const day = t.at.slice(0, 10);
  const size = t.rollup ? 0 : promptSize(t);
  return model.bands.find(
    (b) =>
      (b.valid_from === null || day >= b.valid_from) &&
      (b.valid_until === null || day < b.valid_until) &&
      (b.min_prompt_tokens === null || size >= b.min_prompt_tokens) &&
      (b.max_prompt_tokens === null || size <= b.max_prompt_tokens),
  );
}

export function findModel(snapshot, raw) {
  const cands = modelCandidates(raw);
  for (const c of cands) {
    const hit = snapshot.models.find((m) => m.model === c || (m.aliases || []).includes(c));
    if (hit) return hit;
  }
  // OpenRouter lists some models only as a ":free" variant. A client that logs the id without
  // the suffix can only have called that variant, so it resolves there; when a paid listing also
  // exists the turn stays unpriced rather than guessed.
  for (const c of cands) {
    if (c.endsWith(':free')) continue;
    const free = snapshot.models.find((m) => m.model === `${c}:free`);
    const paid = snapshot.models.some((m) => m.model === c || m.model.startsWith(`${c}:`) && m.model !== `${c}:free`);
    if (free && !paid) return free;
  }
  return null;
}

// Resolve the price that applied to this turn. Returns { found, ... } with full provenance,
// or { found: false, reason }: never a guessed rate.
export async function resolvePrice(store, turn) {
  const t = normalizeTurn(turn);
  if (!t.model) return { found: false, reason: 'no model on the turn' };
  if (t.provider && LOCAL_PROVIDERS.has(t.provider)) {
    return { found: true, local: true, provider: t.provider, model: normalizeModel(t.model), basis: 'self-hosted: no API price, tokens tracked at $0' };
  }
  // Antigravity runs Claude and GPT too and files them under Google: the model's own maker sets the price.
  const maker = t.provider === 'google' ? (/^claude-/i.test(t.model) ? 'anthropic' : /^gpt-/i.test(t.model) ? 'openai' : null) : null;
  const order = maker ? [maker] : t.provider && FIRST_PARTY.includes(t.provider) ? [t.provider] : FIRST_PARTY;
  for (const source of order) {
    let snap = await store.snapshotAt(source, t.snapshot_at || t.at);
    let basis = 'read at or before the turn';
    if (!snap) {
      snap = await store.earliestSnapshot(source);
      basis = 'turn predates the first read of this page; earliest read used';
    }
    if (!snap) continue;
    let model = findModel(snap, t.model);
    if (!model) {
      // The page read at the turn's time predates this model; fall back to the newest read. If the price moved between the
      // read that first listed the model and the newest one, the turn is billed at the newer rate.
      const later = await store.latestSnapshot(source);
      let m = later && later.snapshot_id !== snap.snapshot_id ? findModel(later, t.model) : null;
      if (m) {
        snap = later;
        basis = 'model not on the page read at the turn; later read used';
      } else {
        // Dropped from the page before the turn: bill at the last rate the provider published.
        const prior = store.lastSnapshotListing ? await store.lastSnapshotListing(source, modelCandidates(t.model), t.at) : null;
        m = prior ? findModel(prior, t.model) : null;
        if (!m) continue;
        snap = prior;
        basis = `model no longer on the page; last published rate (read ${prior.fetched_at.slice(0, 10)}) used`;
      }
      model = m;
    }
    const b = pickBand(model, t);
    if (!b && model.unit_prices?.length && !model.bands.length)
      return { found: false, reason: `${model.display} is priced per ${[...new Set(model.unit_prices.map((u) => u.unit))].join(', ')} on its page, not per token`, source, unit_prices: model.unit_prices };
    if (!b) return { found: false, reason: `${model.display} has no published band for a ${promptSize(t)}-token prompt on ${t.at.slice(0, 10)}`, source };
    return {
      found: true,
      local: false,
      provider: model.provider,
      model: model.model,
      display: model.display,
      band: b,
      basis,
      ref: { source, snapshot_id: snap.snapshot_id, source_url: snap.source_url, page_url: snap.page_url, fetched_at: snap.fetched_at, last_seen_at: snap.last_seen_at || snap.fetched_at, parser: snap.parser },
    };
  }
  for (const pinned of [GOOGLE_CLOUD, OPENAI_RETIRED]) {
    const model = order.includes(pinned.source) ? findModel(pinned, t.model) : null;
    const b = model && pickBand(model, t);
    if (!b) continue;
    const { snapshot_id, source, fetched_at, parser } = pinned;
    const page = pinned.pages?.[model.model];
    return {
      found: true,
      local: false,
      provider: model.provider,
      model: model.model,
      display: model.display,
      band: b,
      basis: `${pinned.basis} (read ${fetched_at.slice(0, 10)}) used`,
      ref: { source, snapshot_id, source_url: page || pinned.source_url, page_url: page || pinned.page_url, fetched_at, last_seen_at: fetched_at, parser },
    };
  }
  const served = servedAs(t.model, t.at);
  if (served) {
    const price = await resolvePrice(store, { ...t, model: served.model });
    return price.found ? { ...price, basis: `${served.why}; ${price.basis}` } : price;
  }
  const read = (await Promise.all(order.map((s) => store.latestSnapshot(s)))).filter(Boolean).map((s) => s.source);
  return { found: false, reason: read.length ? `"${t.model}" is not on ${read.join(', ')} pricing pages as last read` : 'no provider page has been read yet' };
}

const COMPONENTS = [
  ['input_tokens', 'input'],
  ['output_tokens', 'output'],
  ['cache_read_tokens', 'cache_read'],
  ['cache_write_5m_tokens', 'cache_write_5m'],
  ['cache_write_1h_tokens', 'cache_write_1h'],
];

export async function priceTurn(store, turn) {
  const t = normalizeTurn(turn);
  const price = await resolvePrice(store, t);
  const tokens = {
    input: t.input_tokens,
    output: t.output_tokens,
    cache_read: t.cache_read_tokens,
    cache_write_5m: t.cache_write_5m_tokens,
    cache_write_1h: t.cache_write_1h_tokens,
    reasoning: t.reasoning_tokens,
  };
  const total_tokens = t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_write_5m_tokens + t.cache_write_1h_tokens;
  const cacheBase = t.input_tokens + t.cache_read_tokens + t.cache_write_5m_tokens + t.cache_write_1h_tokens;
  const base = { turn: t, tokens, total_tokens, cache_hit_rate: cacheBase ? t.cache_read_tokens / cacheBase : null };
  const ranged = t.cache_read_low_tokens !== null;
  if (ranged) base.cache_range = { low_tokens: t.cache_read_low_tokens, high_tokens: t.cache_read_high_tokens, low_hit_rate: cacheBase ? t.cache_read_low_tokens / cacheBase : null, high_hit_rate: base.cache_hit_rate };
  // A turn with no token counts at all carries no usage: the lane's hook did not read it. Storing it
  // as a priced $0 would read as free work, so it is flagged instead and stays out of spend.
  if (total_tokens === 0) {
    return { ...base, status: 'no_tokens', cost_usd: null, cost_nano: null, reason: 'turn reported 0 tokens: the lane is not logging usage, so no cost can be computed', price: price.found ? price : null };
  }
  if (!price.found) return { ...base, status: 'unpriced', cost_usd: null, cost_nano: null, reason: price.reason, price: null };
  if (price.local) return { ...base, status: 'local', cost_usd: 0, cost_nano: '0', components: {}, price };
  if (price.band.quarantined) return { ...base, status: 'quarantined', cost_usd: null, cost_nano: null, reason: price.band.quarantined, price };
  let total = 0n;
  const components = {};
  const unpriced = [];
  for (const [tk, field] of COMPONENTS) {
    const n = t[tk];
    if (!n) continue;
    const c = costNano(n, price.band[field]);
    if (c === null) {
      unpriced.push(field);
      continue;
    }
    components[field] = { tokens: n, usd_per_mtok: price.band[field], usd: nanoToUsd(c) };
    total += c;
  }
  // Without cache reads every cached token would have been fresh input: what caching saved.
  const savedNano = t.cache_read_tokens && price.band.cache_read !== null
    ? costNano(t.cache_read_tokens, price.band.input) - costNano(t.cache_read_tokens, price.band.cache_read)
    : 0n;
  // The same turn if only the low end was read from cache: the difference was fresh input. Both
  // parts are priced whole, so it matches a turn sent with that split to the nano-dollar.
  if (ranged) {
    const { input, cache_read } = price.band;
    const at = (tokens, rate) => (tokens ? costNano(tokens, rate) ?? 0n : 0n);
    const [low, high] = [t.cache_read_low_tokens, t.cache_read_high_tokens];
    const lowCost = total - at(t.input_tokens, input) - at(high, cache_read) + at(t.input_tokens + high - low, input) + at(low, cache_read);
    base.cost_cache_low_nano = lowCost.toString();
    base.savings_cache_low_nano = (cache_read === null ? 0n : at(t.cache_read_low_tokens, input) - at(t.cache_read_low_tokens, cache_read)).toString();
    Object.assign(base.cache_range, { low_cost_usd: nanoToUsd(lowCost), high_cost_usd: nanoToUsd(total) });
  }
  if (isFreePlan(t.plan)) {
    return {
      ...base,
      status: 'shadow',
      cost_usd: nanoToUsd(total),
      cost_nano: total.toString(),
      actual_usd: 0,
      reason: `plan ${t.plan} bills $0; cost is the shadow price at ${price.display}'s list rate`,
      cache_savings_usd: nanoToUsd(savedNano),
      components,
      unpriced_components: unpriced,
      price,
    };
  }
  return {
    ...base,
    status: unpriced.length ? 'partial' : 'priced',
    cost_usd: nanoToUsd(total),
    cost_nano: total.toString(),
    cache_savings_usd: nanoToUsd(savedNano),
    components,
    unpriced_components: unpriced,
    price,
  };
}

// "meta-free", "free", "gemini-free": a plan that bills nothing for the turn.
export const isFreePlan = (plan) => !!plan && /(^|[-_ ])free$/.test(plan);

export { SOURCES };
