import { fail } from '../lib/errors.js';

/** The version each event type is written with now. */
export const CURRENT_VERSION = { 'order.placed': 3, 'order.refunded': 1 };

const cents = value => Math.round(value * 100);

/** `UPCASTERS[type][n]` turns the data of version n into version n + 1. */
const UPCASTERS = {
  'order.placed': {
    // Version 1 had dollars as decimals and knew no other currency, no shipping and no category.
    1: data => ({
      orderId: data.orderId,
      customerId: data.customerId,
      currency: 'USD',
      lines: data.lines.map(line => ({
        sku: line.sku, category: 'other', quantity: line.quantity,
        gross: cents(line.price) * line.quantity, tax: cents(line.tax ?? 0),
      })),
      discount: cents(data.discount ?? 0),
      shipping: 0,
      total: cents(data.total),
    }),
    // Version 2 had one discount without a code, and did not say where the order came from.
    2: ({ discount, ...data }) => ({ ...data, discounts: discount ? [{ code: 'manual', amount: discount }] : [], channel: 'unknown' }),
  },
};

/** The event as if it had been written by the current code. The stored event is not touched. */
export function upcast(event) {
  const current = CURRENT_VERSION[event.type] ?? fail('UNKNOWN_EVENT_TYPE', `Unknown event ${event.type}`);
  if (event.version > current) fail('UNKNOWN_EVENT_VERSION', `${event.type} version ${event.version} is newer than this code`);
  let { version, data } = event;
  for (; version < current; version++) data = UPCASTERS[event.type][version](data);
  return { ...event, version, data };
}
