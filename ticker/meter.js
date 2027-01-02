'use strict';
// Reads Claude Code and Antigravity (agy) transcripts as they are written and prices each reply once.
const fs = require('fs');
const path = require('path');
const pricing = require('./pricing.js');
const { IMAGE_USD, claudeImages, agyImages } = require('./images.js');

function toTurn(entry) {
  const m = entry && entry.message;
  const u = m && m.usage;
  if (!u || !m.id || !entry.timestamp || m.model === '<synthetic>') return null;
  const split = u.cache_creation || {};
  const w1h = split.ephemeral_1h_input_tokens || 0;
  const w5m = split.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens || 0) - w1h);
  return {
    id: m.id,
    model: m.model,
    at: entry.timestamp,
    input_tokens: u.input_tokens || 0,
    output_tokens: u.output_tokens || 0,
    cache_read_tokens: u.cache_read_input_tokens || 0,
    cache_write_5m_tokens: w5m,
    cache_write_1h_tokens: w1h,
  };
}

// agy logs one line per model step: brain/<conversation>/.system_generated/logs/transcript.jsonl
function toAgyTurn(entry, file) {
  if (!entry || !entry.model || entry.input_tokens === undefined || !entry.created_at) return null;
  return {
    id: `${file}:${entry.step_index}`,
    provider: 'google',
    // effort tiers are billed at the base model price
    model: entry.model.replace(/(-tiered)?-(minimal|low|medium|high)$/, ''),
    at: entry.created_at,
    input_tokens: Number(entry.input_tokens) || 0,
    output_tokens: Number(entry.output_tokens) || 0,
    cache_read_tokens: Number(entry.cache_read_tokens) || 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
  };
}

function agyFiles(roots, since, out = []) {
  for (const root of roots) {
    let convs = [];
    try { convs = fs.readdirSync(root); } catch { continue; }
    for (const c of convs) {
      const p = path.join(root, c, '.system_generated', 'logs', 'transcript.jsonl');
      try { const st = fs.statSync(p); if (st.mtimeMs >= since) out.push([p, st.size, true]); } catch {}
    }
  }
  return out;
}

function walk(dir, since, out = []) {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walk(p, since, out);
    else if (it.name.endsWith('.jsonl')) {
      try { const st = fs.statSync(p); if (st.mtimeMs >= since) out.push([p, st.size]); } catch {}
    }
  }
  return out;
}

class Meter {
  constructor(root, agyRoots = []) {
    this.root = root;
    this.agyRoots = agyRoots;
    this.offsets = new Map();
    this.turns = new Map(); // message id -> turn; a reply is logged several times, last wins
    this.prices = null;
    this.images = new Map(); // asset id or file path -> render, counted once
  }

  scan(since) {
    for (const [file, size, agy] of agyFiles(this.agyRoots, since, [].concat(this.root).flatMap((r) => walk(r, since)))) {
      const from = this.offsets.get(file) || 0;
      if (size <= from) continue;
      let buf;
      try {
        const fd = fs.openSync(file, 'r');
        buf = Buffer.alloc(size - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        fs.closeSync(fd);
      } catch { continue; }
      const end = buf.lastIndexOf(10); // keep a half-written line for next time
      if (end < 0) continue;
      this.offsets.set(file, from + end + 1);
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (!(agy ? /"input_tokens"|Generated image is saved/ : /"usage"| saved: /).test(line)) continue;
        try { this.add(JSON.parse(line), agy ? file : null, file); } catch {}
      }
    }
  }

  add(entry, agyFile, file = '') {
    for (const img of agyFile ? agyImages(entry) : claudeImages(entry)) if (!this.images.has(img.id)) this.images.set(img.id, { ...img, file });
    const turn = agyFile ? toAgyTurn(entry, agyFile) : toTurn(entry);
    if (!turn) return;
    turn.file = this.turns.get(turn.id)?.file ?? file; // a resumed session copies old replies
    this.price(turn);
    this.turns.set(turn.id, turn);
  }

  price(turn) {
    const hit = this.prices && pricing.resolveModel(this.prices, turn.model, turn.provider || 'anthropic');
    const r = pricing.priceTurn(hit && hit.model, turn);
    turn.cost = r.cost_usd;
    // net saving against paying fresh-input price for every prompt token: cheap reads minus the write premium
    const b = r.band;
    const per = (n, rate) => (n * (Number(rate ?? b.input) - Number(b.input))) / 1e6;
    turn.saved = b ? -(per(turn.cache_read_tokens, b.cache_read) + per(turn.cache_write_5m_tokens, b.cache_write_5m) + per(turn.cache_write_1h_tokens, b.cache_write_1h)) : 0;
  }

  setPrices(prices) {
    this.prices = prices;
    for (const t of this.turns.values()) this.price(t);
  }

  // segments: [[startMs, endMs|null]]; only: keep transcripts whose path contains one of these ids
  totals(segments, now = Date.now(), only = null) {
    const wanted = (x) => !only || only.some((id) => x.file.includes(id));
    const sum = { usd: 0, saved: 0, tokens: 0, cacheRead: 0, prompt: 0, turns: 0, unpriced: 0, perMin: 0, recent: [], models: [], last: 0 };
    const byModel = new Map();
    for (const t of this.turns.values()) {
      if (!wanted(t)) continue;
      const at = Date.parse(t.at);
      if (!segments.some(([a, b]) => at >= a && at <= (b ?? now))) continue;
      const prompt = t.input_tokens + t.cache_read_tokens + t.cache_write_5m_tokens + t.cache_write_1h_tokens;
      sum.turns++;
      sum.tokens += prompt + t.output_tokens;
      sum.cacheRead += t.cache_read_tokens;
      sum.saved += t.saved;
      sum.last = Math.max(sum.last, at);
      sum.prompt += prompt;
      if (t.cost == null) sum.unpriced++; else sum.usd += t.cost;
      if (now - at < 60000) sum.perMin += prompt + t.output_tokens;
      const name = t.model.replace(/^claude-/, '');
      const row = byModel.get(name) || { model: name, tokens: 0, usd: 0, unpriced: 0 };
      row.tokens += prompt + t.output_tokens;
      if (t.cost == null) row.unpriced++; else row.usd += t.cost;
      byModel.set(name, row); // insertion order: a model keeps its line once it appears
      sum.recent.push({ at, model: t.model.replace(/^claude-/, ''), usd: t.cost, tokens: prompt + t.output_tokens });
    }
    for (const img of this.images.values()) {
      if (!wanted(img)) continue;
      const at = Date.parse(img.at);
      if (!segments.some(([a, b]) => at >= a && at <= (b ?? now))) continue;
      const price = IMAGE_USD[img.model];
      const name = img.model.replace(/^gemini-/, '');
      const row = byModel.get(name) || { model: name, images: 0, usd: 0, unpriced: 0, approx: !!(price && price.approx) };
      row.images++;
      if (price) { row.usd += price.usd; sum.usd += price.usd; } else { row.unpriced++; sum.unpriced++; }
      byModel.set(name, row);
    }
    sum.recent = sum.recent.sort((x, y) => y.at - x.at).slice(0, 12);
    sum.models = [...byModel.values()];
    return sum;
  }
}

const elapsed = (segments, now = Date.now()) => segments.reduce((n, [a, b]) => n + ((b ?? now) - a), 0);

module.exports = { Meter, toTurn, toAgyTurn, elapsed };
