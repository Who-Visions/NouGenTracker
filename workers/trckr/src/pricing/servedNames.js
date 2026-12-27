// Names a client logs for a model that is sold under another name. Tried only when the logged name has
// no price of its own, and only where there is evidence of which model it is.
import { normalizeModel } from './core.js';

// Antigravity's conversation databases log Gemini 3.5 Flash as gemini-3-flash-a and -b: from May 21 to
// July 18, 2026 they carry the same internal codes as gemini-3.5-flash (M20) and the code this repo's
// token_tracker.py has mapped to it since June (M132). Later months were not checked.
const FLASH_CHECKED_UNTIL = '2026-08-01';

export function servedAs(raw, at) {
  const m = normalizeModel(raw);
  if (/^gemini-3-flash-[ab]$/.test(m)) {
    return String(at) < FLASH_CHECKED_UNTIL ? { model: 'gemini-3.5-flash', why: "Antigravity's internal name for Gemini 3.5 Flash" } : null;
  }
  // Effort and thinking modes bill at the model's own rates; the extra tokens are output.
  if (/^gemini-3-1-pro-(?:low|high)$/.test(m)) return { model: 'gemini-3.1-pro-preview', why: 'Gemini 3.1 Pro at a set effort' };
  if (/^claude-.+-thinking$/.test(m)) return { model: m.replace(/-thinking$/, ''), why: 'the same Claude model with thinking on' };
  return null;
}
