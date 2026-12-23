import { fail } from './errors.js';

/** Digits after the decimal point, per currency. */
const EXPONENT = { USD: 2, EUR: 2, GBP: 2, JPY: 0, KWD: 3 };

export function exponentOf(currency) {
  return EXPONENT[currency] ?? fail('UNKNOWN_CURRENCY', `Unknown currency ${currency}`);
}

export const sum = numbers => numbers.reduce((total, n) => total + n, 0);

/** value × basisPoints / 10000, to a whole minor unit; halves go away from zero. */
export function percentOf(value, basisPoints) {
  const magnitude = Math.floor((Math.abs(value) * basisPoints + 5000) / 10000);
  return value < 0 ? -magnitude || 0 : magnitude;
}

/** Splits a whole amount in proportion to the weights. The parts add up to the total. */
export function allocate(total, weights) {
  const all = sum(weights);
  const parts = weights.map(weight => Math.floor((total * weight) / all));
  for (let i = 0, rest = total - sum(parts); i < rest; i++) parts[i]++;
  return parts;
}

/** For display only: 1234 USD → "12.34 USD". */
export function format(amount, currency) {
  const digits = exponentOf(currency);
  return `${(amount / 10 ** digits).toFixed(digits)} ${currency}`;
}
