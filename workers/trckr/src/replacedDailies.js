// Phoebus daily rows replaced on 2026-12-09, when commit 4126a45 swapped its first Antigravity counts for
// exact ones from Antigravity's own databases. The exact rows have other request ids, so both stayed in
// the ledger (Dave ordered the old ones marked as repeats, 2026-12-27). Left out on purpose, so they
// still count: May 22, 26, 27 and 31, where the exact count is lower and some chats of that month have
// no database to count from, and May 11, which has no exact Antigravity count.
const LANE = 'phoebus-dailies-backfill';
const MODELS = {
  '2026-05-20': ['gemini-3.5-flash-low'],
  '2026-05-21': ['gemini-3.5-flash-high'],
  '2026-05-23': ['claude-opus-4-6-thinking', 'gemini-3.5-flash-medium'],
  '2026-05-24': ['gemini-3.5-flash-high'],
  '2026-05-25': ['claude-opus-4-6-thinking', 'gemini-3.5-flash-high', 'gemini-3.5-flash-low', 'gemini-3.5-flash-medium', 'gpt-oss-120b-medium'],
  '2026-05-28': ['gemini-3.5-flash-medium'],
  '2026-05-30': ['gemini-3.5-flash-medium'],
  '2026-06-05': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview', 'gemini-3.5-flash-medium'],
  '2026-07-30': ['gemini-3-flash-preview'],
  '2026-08-19': ['gemini-3-flash-preview'],
  '2026-09-03': ['claude-opus-4-6-thinking'],
  '2026-09-04': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-09-06': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-09-07': ['gemini-3-flash-preview'],
  '2026-09-08': ['gemini-3-flash-preview'],
  '2026-09-09': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview', 'gemini-3.1-pro-low'],
  '2026-09-10': ['gemini-3-flash-preview'],
  '2026-09-11': ['gemini-3-flash-preview'],
  '2026-09-12': ['gemini-3-flash-preview'],
  '2026-09-13': ['gemini-3-flash-preview'],
  '2026-09-14': ['gemini-3-flash-preview'],
  '2026-09-15': ['gemini-3-flash-preview'],
  '2026-09-16': ['gemini-3-flash-preview'],
  '2026-09-17': ['gemini-3-flash-preview'],
  '2026-09-18': ['gemini-3-flash-preview'],
  '2026-09-19': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-09-20': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-09-21': ['gemini-3-flash-preview'],
  '2026-09-23': ['gemini-3-flash-preview'],
  '2026-09-28': ['claude-opus-4-6-thinking'],
  '2026-09-29': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-09-30': ['gemini-3-flash-preview'],
  '2026-10-01': ['gemini-3-flash-preview'],
  '2026-10-02': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-10-03': ['gemini-3-flash-preview'],
  '2026-10-04': ['claude-opus-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-10-05': ['gemini-3-flash-preview'],
  '2026-10-07': ['gemini-3-flash-preview'],
  '2026-10-08': ['gemini-3-flash-preview'],
  '2026-10-09': ['gemini-3-flash-preview'],
  '2026-10-10': ['claude-sonnet-4-6-thinking', 'gemini-3-flash-preview'],
  '2026-10-14': ['Claude Opus 5.5 (Low)'],
  '2026-10-15': ['Claude Opus 5.5 (Low)', 'gemini-3-flash-preview'],
  '2026-10-16': ['Gemini 4 Argon (Low)', 'gemini-3-flash-preview'],
  '2026-10-19': ['gemini-3-flash-preview'],
  '2026-10-20': ['Gemini 4 Argon (Low)', 'gemini-3-flash-preview'],
  '2026-10-21': ['gemini-3-flash-preview'],
  '2026-10-22': ['gemini-3-flash-preview'],
  '2026-10-23': ['Claude Opus 5.5 (Low)', 'gemini-3-flash-preview'],
  '2026-10-24': ['Claude Opus 5.5 (Low)', 'gemini-3-flash-preview'],
  '2026-10-26': ['gemini-3-flash-preview'],
  '2026-10-27': ['gemini-3-flash-preview'],
  '2026-10-28': ['gemini-3-flash-preview'],
  '2026-11-24': ['Gemini 4 Carbon (Low)', 'Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)', 'gemini-3-flash-preview'],
  '2026-11-25': ['Claude Opus 5.5 (Low)', 'Gemini 4 Carbon (Low)', 'Gemini 4 Carbon (Medium)', 'Gemini 4 Hydrogen (Low)', 'Gemini 4 Neon (Low)'],
  '2026-11-27': ['Gemini 4 Neon (Low)'],
  '2026-11-28': ['Gemini 4 Neon (Low)'],
};
const REPLACED = new Set(Object.entries(MODELS).flatMap(([day, models]) => models.map((m) => `dailies:phoebus:${day}:${m}:est`)));

// Only while the lane still holds exact usage for that day, so the usage never drops out altogether.
export function replacedDaily(r, rows) {
  if (r.lane !== LANE || !REPLACED.has(r.request_id)) return null;
  const day = r.request_id.split(':')[2];
  return rows.some((o) => o.lane === LANE && o.tokens > 0 && o.request_id.startsWith(`dailies:phoebus:${day}:`) && !o.request_id.endsWith(':est')) ? `copy:${LANE}` : null;
}
