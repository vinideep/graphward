import { createAudit } from './audit/audit.js';
import { createEventLog } from './events/log.js';
import { createLedger } from './ledger/ledger.js';
import { systemClock } from './lib/clock.js';
import { createLocks } from './lib/locks.js';
import { createStore } from './store/store.js';

/** Everything a domain function needs. `gateway` has `charge` and `refund`, both async. */
export function createApp({ clock = systemClock, gateway }) {
  let ids = 0;
  return {
    clock, gateway,
    store: createStore(),
    locks: createLocks(),
    audit: createAudit({ clock }),
    ledger: createLedger({ clock }),
    log: createEventLog({ clock }),
    nextId: prefix => `${prefix}_${++ids}`,
  };
}
