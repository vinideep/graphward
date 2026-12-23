import { DomainError } from '../lib/errors.js';

const bad = (position, message) => { throw new DomainError('BAD_FILTER', `${message} at ${position}`, { position }); };
const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'LIKE', 'IS', 'NULL', 'TRUE', 'FALSE']);

function tokenize(text) {
  const tokens = [];
  const pattern = /\s+|(<=|>=|!=|=|<|>|\(|\)|,)|(-?\d+(?:\.\d+)?)(?![\w.])|([A-Za-z_]\w*(?:\.\w+)*)|'((?:[^']|'')*)'/y;
  while (pattern.lastIndex < text.length) {
    const position = pattern.lastIndex;
    const match = pattern.exec(text);
    if (!match) bad(position, 'Unexpected text');
    const [, symbol, number, word, string] = match;
    if (symbol) tokens.push({ kind: symbol, position });
    else if (number !== undefined) tokens.push({ kind: 'value', value: Number(number), position });
    else if (string !== undefined) tokens.push({ kind: 'value', value: string.replaceAll("''", "'"), position });
    else if (word) {
      const upper = word.toUpperCase();
      if (upper === 'TRUE' || upper === 'FALSE') tokens.push({ kind: 'value', value: upper === 'TRUE', position });
      else if (upper === 'NULL') tokens.push({ kind: 'NULL', value: null, position });
      else tokens.push(KEYWORDS.has(upper) ? { kind: upper, position } : { kind: 'field', value: word, position });
    }
  }
  return [...tokens, { kind: 'end', position: text.length }];
}

// Three-valued logic: true, false, or null for unknown.
const not = value => (value === null ? null : !value);
const and = (a, b) => (a === false || b === false ? false : a === null || b === null ? null : true);
const or = (a, b) => not(and(not(a), not(b)));
const COMPARE = { '=': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };
const compare = (operator, a, b) => (a === null || b === null || typeof a !== typeof b ? null : COMPARE[operator](a, b));

function like(value, pattern) {
  if (typeof value !== 'string' || typeof pattern !== 'string') return null;
  const source = [...pattern].map(char => (char === '%' ? '.*' : char === '_' ? '.' : char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))).join('');
  return new RegExp(`^${source}$`, 'su').test(value);
}

function read(row, path) {
  let value = row;
  for (const key of path) value = value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? value[key] : undefined;
  return value ?? null;
}

export function compileFilter(text) {
  if (!text?.trim()) return () => true;
  const tokens = tokenize(text);
  let at = 0;
  const accept = kind => (tokens[at].kind === kind ? tokens[at++] : undefined);
  const expect = kind => accept(kind) ?? bad(tokens[at].position, `Expected ${kind}`);
  const literal = () => (accept('value') ?? accept('NULL') ?? bad(tokens[at].position, 'Expected a value')).value;

  const disjunction = () => { let left = conjunction(); while (accept('OR')) { const a = left, b = conjunction(); left = row => or(a(row), b(row)); } return left; };
  const conjunction = () => { let left = negation(); while (accept('AND')) { const a = left, b = negation(); left = row => and(a(row), b(row)); } return left; };
  const negation = () => { if (!accept('NOT')) return primary(); const inner = negation(); return row => not(inner(row)); };
  const primary = () => {
    if (accept('(')) { const inner = disjunction(); expect(')'); return inner; }
    const path = expect('field').value.split('.');
    const get = row => read(row, path);
    if (accept('IS')) { const negated = accept('NOT'); expect('NULL'); return row => (get(row) === null) !== Boolean(negated); }
    const operator = Object.keys(COMPARE).find(kind => accept(kind));
    if (operator) { const wanted = literal(); return row => compare(operator, get(row), wanted); }
    const wrap = accept('NOT') ? test => row => not(test(row)) : test => test;
    if (accept('IN')) {
      expect('(');
      const values = [literal()];
      while (accept(',')) values.push(literal());
      expect(')');
      return wrap(row => { const value = get(row); return values.reduce((found, wanted) => or(found, compare('=', value, wanted)), false); });
    }
    if (accept('BETWEEN')) { const low = literal(); expect('AND'); const high = literal(); return wrap(row => and(compare('>=', get(row), low), compare('<=', get(row), high))); }
    if (accept('LIKE')) { const pattern = literal(); return wrap(row => like(get(row), pattern)); }
    return bad(tokens[at].position, 'Expected a comparison');
  };
  const root = disjunction();
  if (tokens[at].kind !== 'end') bad(tokens[at].position, 'Unexpected text');
  return row => root(row) === true;
}
