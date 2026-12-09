// Muse (Meta) reports input/output per turn but no cache column. Senders are asked to split the
// re-read prefix into cache_read_tokens themselves (muse-connector/dav1d-turns.json), but some
// writers (e.g. backfill imports) still send the whole context as input with cache_read 0, which
// bills every cached token at the fresh rate. When that happens, derive the split here from the
// previous turn in the same session: its whole prompt is the repeated prefix, the growth is input.
// The first turn of a session stays all input. The row is labelled cache_estimated.

const MUSE = /^(meta[-/])?muse-/i;

export function needsMuseSplit(t) {
  const provider = String(t.provider || '').toLowerCase();
  return (
    MUSE.test(String(t.model || '')) &&
    (!provider || ['meta', 'meta-app', 'meta-ai', 'muse', 'muse-spark'].includes(provider)) &&
    !Number(t.cache_read_tokens) &&
    !(t.cache_estimated === true || t.cache_estimated === 1) &&
    Number(t.input_tokens) > 0 &&
    !!t.session_id
  );
}

// Pure: given the turn and the previous turn's prompt size, return the turn to price.
export function splitMuse(t, prevPrompt) {
  const input = Math.trunc(Number(t.input_tokens) || 0);
  const prev = Math.trunc(Number(prevPrompt) || 0);
  if (prev <= 0 || input <= prev) return t;
  return { ...t, input_tokens: input - prev, cache_read_tokens: prev, cache_estimated: true };
}

export async function estimateMuseCache(store, owner, t) {
  if (!needsMuseSplit(t)) return t;
  const session_id = String(t.session_id).slice(0, 200);
  // A replay of a stored turn keeps the stored turn's time, so later turns never become its
  // predecessor (an undated retry would otherwise re-split against the newest turn).
  const stored = t.request_id ? (await store.listTurns(owner, { session_id, limit: 500 })).find((r) => r.request_id === t.request_id) : null;
  const parsed = t.at ? new Date(t.at) : null;
  const at = stored?.at || (parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString());
  const rows = await store.listTurns(owner, { session_id, until: at, limit: 5 });
  const prev = rows.find((r) => r.request_id !== t.request_id && MUSE.test(String(r.model || '')));
  if (!prev) return t;
  const prompt = (prev.input_tokens || 0) + (prev.cache_read_tokens || 0) + (prev.cache_write_5m_tokens || 0) + (prev.cache_write_1h_tokens || 0);
  return splitMuse(t, prompt);
}
