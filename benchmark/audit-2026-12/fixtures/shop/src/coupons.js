import { db } from "./db.js";

// A coupon is either { percent } or { amountCents }, and expires at the end of its expiry date.
export function applyCoupons(subtotalCents, codes, now = new Date()) {
  let total = subtotalCents;
  for (const code of codes) {
    const coupon = db.coupons.get(code);
    if (!coupon) throw new Error(`Unknown coupon ${code}`);
    if (new Date(coupon.expires) < now) throw new Error(`Coupon ${code} has expired`);
    if (coupon.percent) total -= Math.round(subtotalCents * coupon.percent / 100);
    if (coupon.amountCents) total -= coupon.amountCents;
  }
  return total;
}
