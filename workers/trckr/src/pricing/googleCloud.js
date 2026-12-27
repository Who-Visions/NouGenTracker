// Google models still sold on Google Cloud but gone from the ai.google.dev page Trckr reads. These
// are the Global, Standard-tier rates on the Cloud pricing page as read on the date below. resolvePrice
// uses them last: a rate read live from any provider page wins.
import { band } from './core.js';

const RATES = (input, output, cache_read) => ({ input, output, cache_read, cache_write_5m: null, cache_write_1h: null });
const card = (model, display, bands) => ({ provider: 'google', model, display, notes: null, aliases: [], bands });

export const GOOGLE_CLOUD = {
  snapshot_id: 'google-cloud-card-2026-12-27',
  source: 'google',
  source_url: 'https://cloud.google.com/model-garden/pricing',
  page_url: 'https://cloud.google.com/model-garden/pricing',
  fetched_at: '2026-12-27T22:02:00.000Z',
  parser: 'google-cloud-card/1+pinned',
  basis: "not on Google's Gemini API pricing page; Google Cloud rate",
  models: [
    // Introductory price through December 31, 2026.
    card('gemini-3-7-flash', 'Gemini 3.7 Flash', [
      band(RATES(0.75, 3.75, 0.075), { valid_until: '2027-01-01' }),
      band(RATES(1.5, 7.5, 0.15), { valid_from: '2027-01-01' }),
    ]),
    card('gemini-3-5-flash', 'Gemini 3.5 Flash', [band(RATES(1.5, 9, 0.15))]),
    card('gemini-2-5-flash', 'Gemini 2.5 Flash', [band(RATES(0.3, 2.5, 0.03))]),
    card('gemini-2-5-pro', 'Gemini 2.5 Pro', [
      band(RATES(1.25, 10, 0.125), { max_prompt_tokens: 200000 }),
      band(RATES(2.5, 15, 0.25), { min_prompt_tokens: 200001 }),
    ]),
  ],
};
