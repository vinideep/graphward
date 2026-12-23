export function createAudit({ clock }) {
  const records = [];
  return {
    async record({ tenantId, actor = 'system', action, subject, details = {} }) {
      records.push({ at: clock.now(), tenantId, actor, action, subject, details: structuredClone(details) });
    },
    list: tenantId => records.filter(record => record.tenantId === tenantId).map(record => structuredClone(record)),
  };
}
