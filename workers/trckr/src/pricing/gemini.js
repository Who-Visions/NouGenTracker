// Google Gemini: https://ai.google.dev/gemini-api/docs/pricing.md.txt. Reads the Markdoc page and
// the Markdown-with-HTML-tables page Google switched to in December 2026 (rewritten to the Markdoc
// shape first). The rendered HTML page is not attempted: an unreadable page shows as unknown.
// Reads the Standard tab of each model section. Prompt-size tiers ("<= 200k") and dated
// schedules ("through November 30, 2026" / "starting December 1, 2026") become bands, so a
// turn is priced by its own size and its own date.
import { band, dayAfter, detectUnit, dollars, gateBand, isoDate, normalizeModel, parseThreshold } from './core.js';

const FEATURES = [
  ['input', /^input price/i],
  ['output', /^output price/i],
  ['cache_read', /^context caching price/i],
];

// Ids Google's docs redirect to a differently named model page.
const REDIRECTED_IDS = { 'gemini-helium': ['gemini-4-helium'] };

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

function toMarkdoc(text) {
  if (/\{%\s*table\s*%\}/.test(text) || !/<table/i.test(text)) return text;
  const cell = (raw) => {
    const lines = decode(raw.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[a-z][^>]*>/gi, ' '))
      .split('\n')
      // A leading "*" or "---" inside a cell would read as a Markdoc cell or row break.
      .map((l) => l.replace(/[ \t]+/g, ' ').trim().replace(/^(?:\*\s+|-{3,}$)/, ''))
      .filter(Boolean);
    return `* ${lines.join('\n  ') || '-'}`;
  };
  return text
    .replace(/^(##[ \t]+.*?)[ \t]*\{#([^}\s]+)\}[ \t]*$/gm, '$1 {% id="$2" %}')
    .replace(/(?:^(standard|batch|flex|priority)[ \t]*\n\s*)?(<table[^>]*>[\s\S]*?<\/table>)/gim, (_, label, table) => {
      const body = [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
        .map((r) => [...r[1].matchAll(/<t[dh](?:\s[^>]*)?>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cell(c[1])).join('\n'))
        .filter(Boolean)
        .join('\n---\n');
      const block = `{% table %}\n${body}\n{% /table %}`;
      if (!label) return block;
      const title = label[0].toUpperCase() + label.slice(1).toLowerCase();
      return `{% tabs %}\n{% tab title="${title}" %}\n${block}\n{% /tab %}\n{% /tabs %}`;
    });
}

function standardTable(body) {
  const tab = body.match(/\{%\s*tab title="Standard"\s*%\}([\s\S]*?)\{%\s*\/tab\s*%\}/);
  if (tab) return tab[1];
  if (/\{%\s*tabs\s*%\}/.test(body)) return null; // tabs without Standard: another SKU
  const table = body.match(/\{%\s*table\s*%\}([\s\S]*?)\{%\s*\/table\s*%\}/);
  return table ? table[1] : null;
}

function rows(table) {
  return table
    .split(/\n\s*---\s*\n/)
    .map((chunk) => {
      const cells = [];
      for (const raw of chunk.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('{%')) continue;
        if (line.startsWith('* ')) cells.push(line.slice(2).trim());
        else if (cells.length) cells[cells.length - 1] += `\n${line}`;
      }
      return cells;
    })
    .filter((c) => c.length >= 3);
}

// Splits one paid-tier cell into token rates and per-unit rates. text: per-token rates for text (or
// untagged) tokens. media: per-token rates tagged audio/image/video only, used when a model has no
// text rate for that field (a TTS model's output is audio tokens). units: rates per second, image,
// character and the like, which are not per-token and are recorded with their unit, never billed
// against a token count.
const PER_UNIT = /per\s+((?:\d[\d,]*\s*)?(?:s|secs?|seconds?|mins?|minutes?|images?|characters?|chars?|pages?|videos?|frames?)\b(?:\s+(?:audio|video|image|output))?)/i;

function entries(paid, unit) {
  const out = { text: [], media: [], units: [] };
  for (const piece of paid.split('\n').map((s) => s.trim()).filter(Boolean)) {
    if (/storage|per hour|\/\s*1,000\b(?!,)|per 1,000 (?:requests|search|grounded)/i.test(piece)) continue;
    const v = dollars(piece);
    if (v === null) continue;
    const until = piece.match(/\bthrough\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
    const from = piece.match(/\b(?:starting|effective|from|after)\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
    const when = { from: from ? isoDate(from[1]) : null, until: until ? isoDate(until[1]) : null };
    const per = piece.match(PER_UNIT);
    if (per) {
      out.units.push({ usd: v, unit: per[1].replace(/\s+/g, ' ').toLowerCase(), ...when });
      continue;
    }
    const pieceUnit = detectUnit(piece) ?? unit;
    if (pieceUnit === null) continue;
    const th = parseThreshold(piece.replace(/\$[0-9.]+/, '')) || {};
    const e = { v: v * pieceUnit, min: th.min_prompt_tokens ?? null, max: th.max_prompt_tokens ?? null, ...when };
    const paren = piece.match(/\(([^)]*)\)/);
    if (paren && /audio|image|video/i.test(paren[1]) && !/text/i.test(paren[1])) out.media.push({ ...e, modality: paren[1].trim().toLowerCase() });
    else out.text.push(e);
  }
  return out;
}

const key = (e) => `${e.min}|${e.max}|${e.from}|${e.until}`;

// The entry of `list` that applies to the band described by `e`.
function match(list, e) {
  if (!list.length) return null;
  const exact = list.find((x) => key(x) === key(e));
  if (exact) return exact;
  const sameTier = list.filter((x) => x.min === e.min && x.max === e.max);
  const sameWindow = list.filter((x) => x.from === e.from && x.until === e.until);
  const flat = list.filter((x) => x.min === null && x.max === null && x.from === null && x.until === null);
  if (sameTier.length === 1 && sameTier[0].from === null && sameTier[0].until === null) return sameTier[0];
  if (sameWindow.length === 1 && sameWindow[0].min === null && sameWindow[0].max === null) return sameWindow[0];
  if (list.length === 1 && flat.length === 1) return flat[0];
  return null;
}

export function parseGemini(text) {
  const models = [];
  const rejected = [];
  if (!text) return { models, rejected };
  const sections = toMarkdoc(String(text).replace(/\r\n/g, '\n')).split(/\n(?=## )/);
  for (const section of sections) {
    const head = section.match(/^## (.*?)\s*\{%\s*id="([^"]+)"\s*%\}/);
    if (!head) continue;
    const sectionId = head[2];
    if (!/^(gemini|gemma)/.test(sectionId)) continue;
    const table = standardTable(section);
    if (!table) continue;
    const r = rows(table);
    const header = r.find((c) => /^feature$/i.test(c[0]));
    const unit = header ? detectUnit(header[2]) : null;
    const found = {};
    for (const cells of r) {
      for (const [field, re] of FEATURES) {
        if (re.test(cells[0]) && !found[field]) found[field] = entries(cells[2], unit);
      }
    }
    const display = head[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
    const id = normalizeModel(sectionId);
    // Per-unit rates (per second, per image, per character) are kept with their unit.
    const unit_prices = [];
    for (const [field, e] of Object.entries(found))
      for (const u of e.units)
        unit_prices.push({ field, unit: u.unit, usd: u.usd, valid_from: u.from, valid_until: u.until ? dayAfter(u.until) : null });
    const notes = [];
    const tokens = (field) => {
      const e = found[field];
      if (!e) return e;
      if (e.text.length || !e.media.length) return e.text;
      notes.push(`${field} billed as ${e.media[0].modality} tokens`);
      return e.media;
    };
    const tin = tokens('input');
    const tout = tokens('output');
    if (!tin?.length || !tout?.length) {
      if (unit_prices.length) {
        // Priced per unit, not per token: listed with its unit, never billed against a token count.
        for (const [field, list] of [['input', tin], ['output', tout]])
          for (const e of list || [])
            unit_prices.push({ field, unit: '1M tokens', usd: e.v, valid_from: e.from, valid_until: e.until ? dayAfter(e.until) : null });
        models.push({ provider: 'google', model: id, display, notes: `priced per ${[...new Set(unit_prices.filter((u) => u.unit !== '1M tokens').map((u) => u.unit))].join(', ')}, not per token`, aliases: [], bands: [], unit_prices });
        continue;
      }
      if (found.input || found.output) rejected.push({ model: id, reason: 'no paid text input/output price on the page' });
      continue;
    }
    found.input = tin;
    found.output = tout;
    found.cache_read = found.cache_read ? found.cache_read.text : null;
    const bands = [];
    for (const e of found.input) {
      const out = match(found.output, e);
      if (!out) {
        rejected.push({ model: id, reason: `no output price matching input tier ${key(e)}` });
        continue;
      }
      const cache = found.cache_read ? match(found.cache_read, e) : null;
      const rates = { input: e.v, output: out.v, cache_read: cache ? cache.v : null, cache_write_5m: null, cache_write_1h: null };
      const why = gateBand(rates);
      if (why) {
        rejected.push({ model: id, reason: why });
        continue;
      }
      // "through Nov 30" ends that day; "starting Dec 1" begins it. Store half-open [from, until).
      const valid_until = e.until ? dayAfter(e.until) : out.until ? dayAfter(out.until) : null;
      bands.push(
        band(rates, {
          min_prompt_tokens: e.min,
          max_prompt_tokens: e.max,
          valid_from: e.from || out.from || null,
          valid_until,
        }),
      );
    }
    if (!bands.length) continue;
    // Only the ids in the section's own model badge line (*[`gemini-x`](/docs/models/...)*), never
    // ids mentioned in callouts such as "requests now route to ...".
    const badge = section.match(/^\s*\*\[`[^\n]*$/m);
    const aliases = badge ? [...badge[0].matchAll(/`((?:gemini|gemma)[a-z0-9.\-]*)`/g)].map((m) => normalizeModel(m[1])) : [];
    aliases.push(...(REDIRECTED_IDS[id] || []));
    models.push({ provider: 'google', model: id, display, notes: notes.length ? notes.join('; ') : null, aliases: [...new Set(aliases)].filter((a) => a !== id), bands, ...(unit_prices.length ? { unit_prices } : {}) });
  }
  return { models, rejected };
}
