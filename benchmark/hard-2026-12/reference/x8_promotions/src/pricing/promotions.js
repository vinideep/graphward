import { allocate, percentOf, sum } from '../lib/money.js';

const ORDER = ['buy_x_get_y', 'category_percent', 'order_percent', 'order_amount'];
const compareIds = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** What a promotion takes off each line, given what is left on them. */
function reductions(promotion, cart, left) {
  const total = sum(left);
  const cap = promotion.maxDiscount ?? Infinity;
  if (promotion.type === 'buy_x_get_y' || promotion.type === 'category_percent') {
    const each = cart.map((line, index) => {
      if (promotion.type === 'category_percent') return line.category === promotion.category ? percentOf(left[index], promotion.basisPoints) : 0;
      if (line.sku !== promotion.sku) return 0;
      return Math.min(left[index], Math.floor(line.quantity / (promotion.buy + promotion.free)) * promotion.free * line.unitAmount);
    });
    return sum(each) > cap ? allocate(cap, each) : each;
  }
  const wanted = promotion.type === 'order_percent' ? percentOf(total, promotion.basisPoints) : promotion.amount;
  const off = Math.min(wanted, cap, total);
  return off ? allocate(off, left) : left.map(() => 0);
}

function better(a, b) {
  if (a.discount !== b.discount) return a.discount > b.discount;
  if (a.applied.length !== b.applied.length) return a.applied.length < b.applied.length;
  const x = [...a.applied].sort(compareIds), y = [...b.applied].sort(compareIds);
  const at = x.findIndex((id, index) => id !== y[index]);
  return at >= 0 && compareIds(x[at], y[at]) < 0;
}

export function bestPromotions(cart, promotions) {
  const full = cart.map(line => line.unitAmount * line.quantity);
  const sorted = [...promotions].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || compareIds(a.id, b.id));
  let best = { applied: [], discount: 0, lines: full };
  const visit = (index, state, groups, closed) => {
    if (better(state, best)) best = state;
    if (closed) return;
    for (let next = index; next < sorted.length; next++) {
      const promotion = sorted[next];
      if (promotion.exclusive && state.applied.length) continue;
      if (promotion.group !== undefined && groups.has(promotion.group)) continue;
      if (sum(state.lines) < (promotion.minSpend ?? 0)) continue;
      const off = reductions(promotion, cart, state.lines);
      const amount = sum(off);
      if (!amount) continue;
      visit(next + 1, { applied: [...state.applied, promotion.id], discount: state.discount + amount, lines: state.lines.map((value, i) => value - off[i]) },
        promotion.group === undefined ? groups : new Set([...groups, promotion.group]), promotion.exclusive);
    }
  };
  visit(0, best, new Set(), false);
  return best;
}
