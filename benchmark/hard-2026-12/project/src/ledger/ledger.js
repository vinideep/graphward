import { fail } from '../lib/errors.js';
import { sum } from '../lib/money.js';

/**
 * Double-entry books. Accounts: `cash`, `revenue`, `tax`, `shipping`. A sale adds to cash and takes
 * the same amount from the others, so revenue has a negative balance; a refund does the opposite.
 */
export function createLedger({ clock }) {
  const postings = [];
  return {
    async post({ tenantId, reference, currency, entries }) {
      const kept = entries.filter(entry => entry.amount !== 0);
      if (kept.some(entry => !Number.isInteger(entry.amount))) fail('BAD_AMOUNT', 'Ledger amounts are whole minor units');
      if (sum(kept.map(entry => entry.amount)) !== 0) fail('UNBALANCED', `Posting ${reference} does not add up to zero`);
      postings.push({ at: clock.now(), tenantId, reference, currency, entries: structuredClone(kept) });
    },
    balance: (tenantId, account, currency) => sum(postings
      .filter(posting => posting.tenantId === tenantId && posting.currency === currency)
      .flatMap(posting => posting.entries.filter(entry => entry.account === account).map(entry => entry.amount))),
    postings: tenantId => postings.filter(posting => posting.tenantId === tenantId).map(posting => structuredClone(posting)),
  };
}
