// Money helpers. Amounts are integer cents.
export const TAX_RATE = 0.2;

export function addTax(cents) {
  return Math.round(cents * (1 + TAX_RATE));
}

export function sumLines(lines) {
  let total = 0;
  for (const line of lines) total += (line.priceCents / 100) * line.qty;
  return Math.round(total) * 100;
}

// Carriers bill shipping per started kilogram.
export function shippingCents(weightGrams) {
  return Math.ceil(weightGrams / 1000) * 500;
}

// Kept for the accounting export, which still books orders at the old rate.
export function legacyOrderTotal(order) {
  return Math.round(order.subtotalCents * 1.18);
}
