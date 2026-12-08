// Meta Model API: Muse Spark. Meta publishes per-model rates on its developer page
// (developer.meta.ai redirects to https://dev.meta.ai/models/muse-spark), one card per model id:
// Input, Cached input and Output in USD per 1M tokens. The page carries no cache-write rate, so
// cache writes stay null (n/a), never guessed.
//
// The bare id "muse-spark" (what the Meta app's own logs report) aliases to the newest standard
// model on the page, not the "-contributor" one: contributor pricing applies only to traffic Meta
// may train on, which a lane opts into by naming that id.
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

const ID = /\b(muse-spark(?:-\d+(?:\.\d+)*)?(?:-contributor)?)\b/gi;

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
    const cached = rateAfter(card, 'cached input');
    const input = rateAfter(card.replace(/cached input\s*:?\s*\$\s*[0-9.]+/gi, ' '), 'input');
    const output = rateAfter(card, 'output');
    if (input === null && output === null) continue; // a mention, not a price card
    seen.add(id);
    const rates = { input, output, cache_read: cached, cache_write_5m: null, cache_write_1h: null };
    const why = gateBand(rates);
    if (why) {
      rejected.push({ model: id, reason: why });
      continue;
    }
    const contributor = id.endsWith('-contributor');
    models.push({
      provider: 'meta',
      model: id,
      display: raw.replace(/^muse-spark/i, 'Muse Spark').replace(/-contributor$/i, ' (contributor)').replace(/-(\d)/, ' $1'),
      notes: contributor ? 'contributor tier: traffic may be used to improve Meta products' : null,
      aliases: [],
      bands: [band(rates)],
    });
  }
  const standard = models.filter((m) => !m.model.endsWith('-contributor'));
  if (standard.length) {
    const top = standard.reduce((a, b) => (newer(versionOf(b.model), versionOf(a.model)) ? b : a));
    if (top.model !== 'muse-spark') top.aliases.push('muse-spark', 'meta/muse-spark');
  }
  return { models, rejected };
}

// The page renders its cards client side for some readers, so a plain fetch can come back with
// no rows. Until it does, Trckr serves Meta's own card as last read by a browser, pinned with that
// read's date and URL. Same text + same parser = same snapshot id, so this never re-dates itself.
export const META_PINNED = {
  page_url: 'https://dev.meta.ai/models/muse-spark',
  read_at: '2026-12-04T22:00:00.000Z',
  text: [
    'muse-spark-1.3 Not used to improve our products. Context window 1M. Input $1.25 Cached input $0.15 Output $4.25',
    'muse-spark-1.3-contributor Used to improve our products. Context window 1M. Input $0.10 Cached input $0.002 Output $0.20',
  ].join('\n'),
};
