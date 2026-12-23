import { fail } from '../lib/errors.js';

/**
 * Turns a filter such as `status = 'placed' AND total = 1200` into a function that says whether a
 * row matches. Only `=` and `AND` are supported so far.
 */
export function compileFilter(text) {
  if (!text?.trim()) return () => true;
  const tests = text.split(/\s+AND\s+/i).map(part => {
    const match = /^\s*(\w+)\s*=\s*(?:'([^']*)'|(-?\d+))\s*$/.exec(part);
    if (!match) fail('BAD_FILTER', `Cannot read "${part}"`, { position: text.indexOf(part) });
    const [, field, string, number] = match;
    const wanted = string ?? Number(number);
    return row => row[field] === wanted;
  });
  return row => tests.every(test => test(row));
}
