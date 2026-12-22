import { CURRENT_VERSION, upcast } from './upcast.js';

export function createEventLog({ clock }) {
  const events = [];
  const store = event => {
    events.push(structuredClone(event));
    return event.sequence;
  };
  return {
    append: (tenantId, type, data) => store({ sequence: events.length + 1, at: clock.now(), tenantId, type, version: CURRENT_VERSION[type], data }),
    /** Loads an event as it was written, with its own version (restoring a backup). */
    restore: ({ tenantId, type, version, data, at = clock.now() }) => store({ sequence: events.length + 1, at, tenantId, type, version, data }),
    /** The stored events, unchanged. For backups; everything else uses `read`. */
    raw: () => events.map(event => structuredClone(event)),
    /** A tenant's events after a sequence number, in order, in their current version. */
    read: (tenantId, after = 0) => events.filter(event => event.tenantId === tenantId && event.sequence > after).map(event => upcast(structuredClone(event))),
  };
}
