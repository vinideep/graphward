import { fail } from '../lib/errors.js';

const ALLOWED = {
  viewer: ['orders.read', 'orders.search', 'reports.read'],
  clerk: ['orders.read', 'orders.search', 'orders.place', 'stock.count'],
  manager: ['orders.read', 'orders.search', 'orders.place', 'orders.refund', 'reports.read', 'stock.count'],
};

export function authorize(user, permission) {
  if (!ALLOWED[user?.role]?.includes(permission)) fail('FORBIDDEN', `${user?.role ?? 'A guest'} may not use ${permission}`);
}
