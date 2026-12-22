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

/**
 * Splits a whole amount in proportion to the weights (largest remainder; a tie goes to the earlier
 * part). The parts always add up to the total, and splitting −x gives exactly the parts of x negated.
 */
export function allocate(total, weights) {
  const all = sum(weights);
  if (!weights.length) return [];
  if (all === 0) return allocate(total, weights.map(() => 1));
  const size = Math.abs(total);
  const parts = weights.map(weight => Math.floor((size * weight) / all));
  const remainders = weights.map((weight, index) => ({ index, left: (size * weight) % all }));
  remainders.sort((a, b) => b.left - a.left || a.index - b.index);
  for (let i = 0, rest = size - sum(parts); i < rest; i++) parts[remainders[i].index]++;
  return total < 0 ? parts.map(part => -part || 0) : parts;
}

/** For display only: 1234 USD → "12.34 USD". */
export function format(amount, currency) {
  const digits = exponentOf(currency);
  return `${(amount / 10 ** digits).toFixed(digits)} ${currency}`;
}
