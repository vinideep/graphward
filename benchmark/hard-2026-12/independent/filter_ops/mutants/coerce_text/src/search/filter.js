import { fail } from '../lib/errors.js';

const TERM = /^(\w+)\s*(!=|<=|>=|=|<|>)\s*(?:'((?:[^']|'')*)'|(-?\d+))$/;
const KEYWORD = /\s+(AND|OR)\s+/iy;

/** Cuts the text at every AND / OR that is not inside a quoted text. */
function split(text) {
  const parts = [];
  const joiners = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") quoted = !quoted;
    else if (!quoted && /\s/.test(text[i])) {
      KEYWORD.lastIndex = i;
      const found = KEYWORD.exec(text);
      if (!found) continue;
      parts.push({ text: text.slice(start, i), at: start });
      joiners.push(found[1].toUpperCase());
      i += found[0].length - 1;
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), at: start });
  return { parts, joiners };
}

function compileTerm({ text, at }) {
  const match = TERM.exec(text.trim());
  if (!match) fail('BAD_FILTER', `Cannot read "${text}"`, { position: at });
  const [, field, op, string, number] = match;
  const wanted = string !== undefined ? string.replaceAll("''", "'") : Number(number);
  if (op !== '=' && op !== '!=' && typeof wanted !== 'number') fail('BAD_FILTER', `${op} needs a number`, { position: at });
  return row => {
    const value = row[field];
    if (value === undefined || value === null) return false;
    if (op === '=') return value === wanted;
    if (op === '!=') return value !== wanted;
    { const n = typeof value === 'string' ? Number(value) : value; if (typeof n !== 'number') return false; return op === '<' ? n < wanted : op === '<=' ? n <= wanted : op === '>' ? n > wanted : n >= wanted; }
    return op === '<' ? value < wanted : op === '<=' ? value <= wanted : op === '>' ? value > wanted : value >= wanted;
  };
}

/**
 * Turns a filter such as `status = 'placed' AND total >= 1200 OR status != 'refunded'` into a
 * function that says whether a row matches.
 */
export function compileFilter(text) {
  if (!text?.trim()) return () => true;
  const { parts, joiners } = split(text);
  const tests = parts.map(compileTerm);
  // AND binds tighter than OR: groups of ANDed terms, any group may match.
  const groups = [[tests[0]]];
  joiners.forEach((joiner, index) => {
    if (joiner === 'OR') groups.push([tests[index + 1]]);
    else groups.at(-1).push(tests[index + 1]);
  });
  return row => groups.some(group => group.every(test => test(row)));
}
