// Accounting state of a turn: how much the numbers can be trusted, kept apart from what they cost.
//   verified    the provider reported the usage (a request id and its usage block)
//   estimated   tokens counted locally: a hosted chat app that cannot see its own usage, an
//               Antigravity transcript, the Chrome extension
//   reconciled  an estimated row later matched to provider-reported usage (set by the store)
// Missing telemetry lowers confidence; it never drops the turn from the ledger.

export const ACCOUNTING = ['verified', 'estimated', 'reconciled'];
const FIELD = /^[a-z][a-z0-9_]{0,31}$/;

// Signals that already marked a row as estimated before the field existed (see migration 0008).
export function impliedAccounting({ client, lane, request_id } = {}) {
  if (!request_id) return 'estimated';
  if (/-est$/.test(client || '') || lane === 'antigravity' || /^(agy-|ext:)/.test(request_id)) return 'estimated';
  return 'verified';
}

const nano = (usd, name) => {
  if (usd === undefined || usd === null || usd === '') return null;
  const v = Number(usd);
  if (!(v >= 0) || v > 1e6) throw new Error(`${name} must be a dollar amount of at least 0`);
  return Math.round(v * 1e9);
};

// Normalize the accounting fields a caller sent with a turn into store meta. Throws on bad input.
export function accountingMeta(t, base) {
  let accounting = typeof t.accounting === 'string' ? t.accounting.trim().toLowerCase() : null;
  if (accounting && !ACCOUNTING.includes(accounting)) throw new Error('accounting must be verified, estimated or reconciled');
  // A caller cannot declare a row reconciled; it sends the verified numbers and the store reconciles.
  if (accounting === 'reconciled') accounting = 'verified';
  if (!accounting) accounting = t.estimated === true ? 'estimated' : impliedAccounting(base);
  if (!base.request_id && accounting !== 'estimated') throw new Error('request_id is required unless accounting is estimated');
  const unknown = Array.isArray(t.unknown)
    ? [...new Set(t.unknown.map((f) => String(f).trim().toLowerCase()).filter((f) => FIELD.test(f)))].slice(0, 12)
    : [];
  let low = nano(t.cost_low_usd, 'cost_low_usd');
  let high = nano(t.cost_high_usd, 'cost_high_usd');
  if (low !== null && high !== null && low > high) [low, high] = [high, low];
  const reconciles = typeof t.reconciles === 'string' && t.reconciles.trim() ? t.reconciles.trim().slice(0, 200) : null;
  if (reconciles && accounting !== 'verified') throw new Error('reconciles needs verified usage');
  return { ...base, accounting, unknown, cost_low_nano: low, cost_high_nano: high, reconciles };
}

// How far the numbers can be trusted, per turn.
export function confidence(accounting, unknown = []) {
  if (accounting !== 'estimated') return unknown.length ? 'medium' : 'high';
  return unknown.length ? 'low' : 'medium';
}
