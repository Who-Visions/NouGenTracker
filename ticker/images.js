'use strict';
// Image renders are billed per picture, which the token price feed does not carry.
// USD per 1K image from https://ai.google.dev/gemini-api/docs/pricing, read 2026-12-29.
const IMAGE_USD = {
  'gemini-3-pro-image': { usd: 0.134 },
  'gemini-3.1-flash-image': { usd: 0.067 },
  'gemini-nano-banana-3': { usd: 0.0336, approx: true }, // the page does not use this name
  // agy logs no model; the Antigravity SDK docs default generate_image to gemini-3.1-flash-lite-image at 1K
  'agy generate_image': { usd: 0.0336, approx: true },
};

// Nougen Art renders as they appear in a Claude Code tool result.
function claudeImages(entry) {
  const content = entry && entry.type === 'user' && entry.message && entry.message.content;
  if (!Array.isArray(content) || !entry.timestamp) return [];
  const texts = content
    .filter((b) => b.type === 'tool_result')
    .flatMap((b) => (Array.isArray(b.content) ? b.content.map((c) => c.text || '') : [String(b.content || '')]));
  return texts.flatMap((t) => {
    const m = /^\s*asset (art_[0-9a-f]+) saved: \S+ \(\d+ bytes, (gemini-[a-z0-9.-]+)/.exec(t);
    return m ? [{ id: m[1], model: m[2], at: entry.timestamp }] : [];
  });
}

// Antigravity's built-in generate_image: the log names the file but not the model.
function agyImages(entry) {
  if (!entry || entry.type !== 'GENERIC' || entry.source !== 'MODEL') return [];
  const m = /^Created At:[\s\S]{0,200}?Generated image is saved at (.+?)\.?\s*$/m.exec(String(entry.content || ''));
  return m ? [{ id: m[1], model: 'agy generate_image', at: entry.created_at }] : [];
}

module.exports = { IMAGE_USD, claudeImages, agyImages };
