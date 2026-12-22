import { percentOf, sum } from '../lib/money.js';

/**
 * Picks promotions for a cart: `{ applied, discount, lines }`. Only whole-order percentages are
 * supported so far, and only the biggest one is used.
 */
export function bestPromotions(cart, promotions) {
  const amounts = cart.map(line => line.unitAmount * line.quantity);
  const total = sum(amounts);
  const best = promotions.filter(promotion => promotion.type === 'order_percent').sort((a, b) => b.basisPoints - a.basisPoints)[0];
  if (!best) return { applied: [], discount: 0, lines: amounts };
  const discount = percentOf(total, best.basisPoints);
  return { applied: [best.id], discount, lines: amounts };
}
