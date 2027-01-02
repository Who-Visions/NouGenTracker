'use strict';
// Which tickers to fold to their header so one column fits the screen.
const FOLDED = 74;
const GAP = 8;

// items: { full: expanded height, folded: folded by hand, touched: when last opened by hand }
// Returns true for each ticker that should be folded. Hand-opened ones keep their room first, then slot order.
function fold(items, room) {
  const out = items.map(() => true);
  let used = items.length * (FOLDED + GAP) - GAP;
  const order = items.map((t, i) => i).sort((a, b) => (items[b].touched || 0) - (items[a].touched || 0) || a - b);
  for (const i of order) {
    const t = items[i];
    if (t.folded || used + t.full - FOLDED > room) continue;
    used += t.full - FOLDED;
    out[i] = false;
  }
  return out;
}

module.exports = { fold, FOLDED };
