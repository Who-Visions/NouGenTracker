// The low and high cache read of a turn whose provider reports none. Muse (Meta) gives input and
// output only, and one estimate per turn let every sender pick its own meaning of "cache". So a Muse
// turn must carry both ends, and the reader chooses (usage({ cache })).
export const CACHE_VIEWS = ['high', 'low'];

const MUSE = /^(meta[-/])?muse-/i;
const META = new Set(['', 'unknown', 'meta', 'meta-app', 'meta-ai', 'muse', 'muse-spark']);
const LOW = 'cache_read_low_tokens';
const HIGH = 'cache_read_high_tokens';
// Counted the way the engine stores them, so a negative field cannot cancel a real one out.
const count = (v) => Math.max(0, Math.trunc(Number(v) || 0));
const sent = (v) => v !== undefined && v !== null;

// Another provider serving Muse (OpenRouter) measures the cache itself, so it is not asked for a range.
const needsRange = (t) => MUSE.test(String(t.model || '').trim()) && META.has(String(t.provider || '').toLowerCase().trim());

export function cacheView(v) {
  const view = v || 'high';
  if (!CACHE_VIEWS.includes(view)) throw new Error('cache must be high or low');
  return view;
}

// Throws, naming the fix, unless the turn's cache range is complete and possible.
export function checkCacheRange(t) {
  const prompt = count(t.input_tokens) + count(t.cache_read_tokens);
  const [low, high] = [t[LOW], t[HIGH]];
  if (!sent(low) && !sent(high)) {
    if (!needsRange(t) || prompt === 0) return;
    throw new Error(`Muse turns need both ${LOW} and ${HIGH}: low is what the turn chain proves was re-read, high adds inherited first-row context`);
  }
  if (!sent(low) || !sent(high)) throw new Error(`send both ${LOW} and ${HIGH}; ${sent(low) ? HIGH : LOW} is missing`);
  for (const [name, v] of [[LOW, low], [HIGH, high]]) if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a whole number of tokens, 0 or more`);
  if (low > high) throw new Error(`${LOW} (${low}) is above ${HIGH} (${high})`);
  if (high > prompt) throw new Error(`${HIGH} (${high}) is above the turn's whole input (${prompt} = input_tokens + cache_read_tokens)`);
}

// The token split a ranged turn is stored with: the high end is the cache read, the rest is input.
// The whole input never changes, so splitting an already split turn gives the same turn.
export function splitRange(input, cacheRead, t) {
  if (!sent(t[LOW]) || !sent(t[HIGH])) return { input_tokens: input, cache_read_tokens: cacheRead, [LOW]: null, [HIGH]: null };
  const [low, high] = [Number(t[LOW]), Number(t[HIGH])];
  return { input_tokens: Math.max(0, input + cacheRead - high), cache_read_tokens: high, [LOW]: low, [HIGH]: high };
}

// A stored row as the chosen view reads it.
export function viewRow(r, cache) {
  if (cache !== 'low' || !sent(r[LOW])) return r;
  const cost = r.cost_cache_low_nano ?? r.cost_nano;
  return {
    ...r,
    input_tokens: r.input_tokens + r.cache_read_tokens - r[LOW],
    cache_read_tokens: r[LOW],
    cost_nano: cost,
    cost_usd: cost === null ? null : cost / 1e9,
    savings_nano: r.savings_cache_low_nano ?? r.savings_nano,
    cache_savings_usd: (r.savings_cache_low_nano ?? r.savings_nano ?? 0) / 1e9,
  };
}
