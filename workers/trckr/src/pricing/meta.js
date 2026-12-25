// Meta Model API: Muse Wonder, Muse Spark and Muse Ember. Meta publishes the rates on
// https://dev.meta.ai/docs/pricing-rate-limits (per 1M tokens: Cached input, Input, Output, per
// model id, Standard and Contributor mode) and one card per model on the models pages. The pages
// carry no cache-write rate, so cache writes stay null (n/a), never guessed.
//
// A card may also carry: a long-context tier ("Over 200K input tokens: ..."), which becomes a second
// band by prompt size; a free window ("Free from YYYY-MM-DD until YYYY-MM-DD", UTC days, end
// exclusive), which becomes a $0 band dated ahead of the paid one; and the rate limits (RPM, TPM),
// kept as notes.
//
// The bare family id ("muse-spark", what the Meta app's own logs report; "muse-wonder";
// "muse-ember") aliases to the newest standard model of that family, never the "-contributor" one:
// contributor pricing applies only to traffic Meta may train on, which a lane opts into by naming
// that id.
import { band, dollars, gateBand, normalizeModel } from './core.js';

const strip = (s) =>
  String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[*_`|]/g, ' ')
    .replace(/\s+/g, ' ');

// The live page is a client-rendered app: its cards reach a plain fetch only as data inside
// <script> tags (Next.js __NEXT_DATA__ / RSC chunks), which strip() drops. This lifts that data into
// the same "Input $x Cached input $y Output $z" text the card parser reads, so one parser serves
// both shapes. Only keys that name a price are read, so a context window or token count is never
// taken for a rate.
const unescapeJs = (s) =>
  s
    .replace(/\\u0024/gi, '$')
    .replace(/\\u0022/gi, '"')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');

const PRICE_KEY = /"([A-Za-z_]*(?:input|output|prompt|completion|cache|cached)[A-Za-z_]*)"\s*:\s*"?\$?\s*([0-9]+(?:\.[0-9]+)?)"?/gi;
const LABELLED = /"(?:label|name|title|type)"\s*:\s*"(cached input|cache read|input|output)(?: price)?"\s*,\s*"(?:value|price|amount|usd)"\s*:\s*"?\$?\s*([0-9]+(?:\.[0-9]+)?)"?/gi;

function labelFor(key) {
  const k = key.toLowerCase();
  if (!/price|cost|usd|per_?m|per_?million|mtok|rate/.test(k)) return null;
  if (/write|creation/.test(k)) return null;
  if (/cache|cached/.test(k)) return 'Cached input';
  if (/input|prompt/.test(k)) return 'Input';
  if (/output|completion/.test(k)) return 'Output';
  return null;
}

export function scriptData(html) {
  const parts = [];
  for (const m of String(html || '').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const js = unescapeJs(m[1]);
    if (!/muse-spark/i.test(js)) continue;
    const text = js
      .replace(LABELLED, (_, label, v) => ` ${/^cache/i.test(label) ? 'Cached input' : label} $${v} `)
      .replace(PRICE_KEY, (all, key, v) => {
        const label = labelFor(key);
        if (!label) return ' ';
        // "input_cost_per_token": 0.00000125 is the same card in USD per token.
        const perToken = /per_?token/i.test(key) && !/million|per_?1?m(?:tok)?\b/i.test(key);
        return ` ${label} $${perToken ? Number((Number(v) * 1e6).toPrecision(12)) : v} `;
      });
    parts.push(text.replace(/[{}[\]",:]/g, ' '));
  }
  return parts.join(' ');
}

const ID = /\b(muse-(?:spark|wonder|ember)(?:-\d+(?:\.\d+)*)?(?:-contributor)?)\b/gi;
const familyOf = (id) => id.match(/^muse-(spark|wonder|ember)/)?.[1] || 'spark';
const LONG = /\bover\s+200k\s+input\s+tokens\b/i;
const FREE = /\bfree\s+from\s+(\d{4}-\d{2}-\d{2})\s+until\s+(\d{4}-\d{2}-\d{2})\b/i;
const LIMITS = /\bRPM\s+([\d,]+|none)\s+TPM\s+([\d,]+|none)/i;

function ratesOf(card) {
  const cached = rateAfter(card, 'cached input');
  const input = rateAfter(card.replace(/cached input\s*:?\s*\$\s*[0-9.]+/gi, ' '), 'input');
  const output = rateAfter(card, 'output');
  return { input, output, cache_read: cached, cache_write_5m: null, cache_write_1h: null };
}

// Rate after a label within the card's own text, e.g. "Cached input $0.15".
function rateAfter(card, label) {
  const m = card.match(new RegExp(`\\b${label}\\b(?:\\s+price)?\\s*:?\\s*(\\$\\s*[0-9]+(?:\\.[0-9]+)?)`, 'i'));
  return m ? dollars(m[1]) : null;
}

const versionOf = (id) => (id.match(/-(\d+(?:-\d+)*)(?:-contributor)?$/)?.[1] || '0').split('-').map(Number);
const newer = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
};

export function parseMeta(text) {
  const body = `${strip(text)} ${scriptData(text)}`.replace(/\s+/g, ' ');
  const models = [];
  const rejected = [];
  const hits = [...body.matchAll(ID)];
  const seen = new Set();
  for (let i = 0; i < hits.length; i++) {
    const raw = hits[i][1];
    const id = normalizeModel(raw);
    if (seen.has(id)) continue;
    // A card runs from its id to the next distinct model id on the page.
    let end = body.length;
    for (let j = i + 1; j < hits.length; j++) {
      if (normalizeModel(hits[j][1]) !== id) {
        end = hits[j].index;
        break;
      }
    }
    const card = body.slice(hits[i].index + raw.length, end);
    const long = card.match(LONG);
    const rates = ratesOf(long ? card.slice(0, long.index) : card);
    if (rates.input === null && rates.output === null) continue; // a mention, not a price card
    seen.add(id);
    const why = gateBand(rates);
    if (why) {
      rejected.push({ model: id, reason: why });
      continue;
    }
    const bands = [];
    const free = card.match(FREE);
    if (free) bands.push(band({ input: 0, output: 0, cache_read: 0, cache_write_5m: null, cache_write_1h: null }, { valid_from: free[1], valid_until: free[2] }));
    if (long) {
      const over = ratesOf(card.slice(long.index + long[0].length));
      const whyOver = gateBand(over);
      if (whyOver) {
        rejected.push({ model: id, reason: `long-context tier: ${whyOver}` });
        continue;
      }
      bands.push(band(rates, { max_prompt_tokens: 200_000 }), band(over, { min_prompt_tokens: 200_001 }));
    } else bands.push(band(rates));
    const lim = card.match(LIMITS);
    const contributor = id.endsWith('-contributor');
    models.push({
      provider: 'meta',
      model: id,
      display: raw.replace(/^muse-(spark|wonder|ember)/i, (_, f) => `Muse ${f[0].toUpperCase()}${f.slice(1).toLowerCase()}`).replace(/-contributor$/i, ' (contributor)').replace(/-(\d)/, ' $1'),
      notes: [
        contributor ? 'contributor tier: traffic may be used to improve Meta products' : null,
        lim ? `rate limits per team: ${lim[1]} RPM, ${lim[2]} TPM` : null,
      ].filter(Boolean).join('; ') || null,
      aliases: [],
      bands,
    });
  }
  for (const fam of ['spark', 'wonder', 'ember']) {
    const standard = models.filter((m) => familyOf(m.model) === fam && !m.model.endsWith('-contributor'));
    if (!standard.length) continue;
    const top = standard.reduce((a, b) => (newer(versionOf(b.model), versionOf(a.model)) ? b : a));
    if (top.model !== `muse-${fam}`) top.aliases.push(`muse-${fam}`, `meta/muse-${fam}`);
  }
  return { models, rejected };
}

// The page renders client side, so a plain fetch comes back with no rows. Until it does, Trckr
// serves Meta's own table as last read by a browser, pinned with that read's date and URL. Same
// text + same parser = same snapshot id, so this never re-dates itself.
// Read in a browser Dec 8 2026, 6:31 PM EST, from https://dev.meta.ai/docs/pricing-rate-limits.
// Muse Ember 1.1 is free Dec 8 to 11:59 PM Pacific Dec 15 2026; as UTC days that is 2026-12-08
// until 2026-12-16 (its last 8 hours, Dec 16 UTC morning, bill at the paid rate).
export const META_PINNED = {
  page_url: 'https://dev.meta.ai/docs/pricing-rate-limits',
  read_at: '2026-12-08T23:31:00.000Z',
  text: [
    'muse-wonder-1.0 Standard mode. Input $4.00 Cached input $0.20 Output $20.00 RPM 3,000 TPM 4,000,000',
    'muse-spark-1.3 Standard mode. Input $1.25 Cached input $0.15 Output $4.25 RPM 3,000 TPM 4,000,000',
    'muse-spark-1.2 Standard mode. Input $1.25 Cached input $0.15 Output $4.25 RPM 3,000 TPM 4,000,000',
    'muse-spark-1.1 Standard mode. Input $1.25 Cached input $0.15 Output $4.25 RPM 3,000 TPM 4,000,000',
    'muse-spark-1.3-contributor Contributor mode. Input $0.10 Cached input $0.002 Output $0.20 RPM 150 TPM 3,000,000',
    'muse-spark-1.2-contributor Contributor mode. Input $0.10 Cached input $0.002 Output $0.20 RPM 150 TPM 3,000,000',
    'muse-ember-1.1 Standard mode. Free from 2026-12-08 until 2026-12-16. Input $0.07 Cached input $0.002 Output $0.35 RPM 150 TPM 3,000,000',
    'muse-ember-1.0 Standard mode. Up to 200K input tokens: Input $0.10 Cached input $0.004 Output $0.50 Over 200K input tokens: Input $0.30 Cached input $0.012 Output $1.50 RPM 3,000 TPM 4,000,000',
  ].join('\n'),
};
