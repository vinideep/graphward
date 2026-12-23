import { fail } from './errors.js';

/** Property order does not matter; list order does. */
function fingerprint(value) {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${fingerprint(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Runs `fn` once per tenant, operation and key. A run that throws is not remembered. */
export async function once(ctx, { tenantId, operation, key, request }, fn) {
  if (!key) fail('IDEMPOTENCY_KEY_REQUIRED', `${operation} needs an idempotencyKey`);
  const id = `${tenantId}:${operation}:${key}`;
  return ctx.locks.withLocks([`once:${id}`], async () => {
    const print = fingerprint(request);
    const seen = await ctx.store.get('idempotency', id);
    if (seen) {
      if (seen.print !== print) fail('IDEMPOTENCY_CONFLICT', `Key ${key} was used for another request`);
      return seen.result;
    }
    const result = await fn();
    await ctx.store.put('idempotency', id, { print, result });
    return result;
  });
}
