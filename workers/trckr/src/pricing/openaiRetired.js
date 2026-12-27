// OpenAI models shut down and gone from the pricing page Trckr reads. Each one's own model page still
// lists its rates; these are those, as read on the date below. Used last, like the Google Cloud card.
import { band } from './core.js';

const card = (id, display, input, output, cache_read) => ({
  provider: 'openai', model: id, display, notes: null, aliases: [],
  bands: [band({ input, output, cache_read, cache_write_5m: null, cache_write_1h: null })],
});

export const OPENAI_RETIRED = {
  snapshot_id: 'openai-retired-card-2026-12-27',
  source: 'openai',
  source_url: 'https://developers.openai.com/api/docs/models/gpt-5.2-codex',
  page_url: 'https://developers.openai.com/api/docs/models/all',
  pages: { 'gpt-5-2-codex': 'https://developers.openai.com/api/docs/models/gpt-5.2-codex', 'gpt-5-1-codex-mini': 'https://developers.openai.com/api/docs/models/gpt-5.1-codex-mini' },
  fetched_at: '2026-12-27T23:09:00.000Z',
  parser: 'openai-retired-card/1+pinned',
  basis: "no longer on OpenAI's pricing page; rate on the model's own page",
  models: [
    card('gpt-5-2-codex', 'GPT-5.2-Codex', 1.75, 14, 0.175),
    card('gpt-5-1-codex-mini', 'GPT-5.1-Codex-Mini', 0.25, 2, 0.025),
  ],
};
