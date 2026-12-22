import { fail } from '../lib/errors.js';
import { getOrder, placeOrder } from '../orders/orders.js';
import { refundOrder } from '../orders/refunds.js';
import { customerTotals } from '../projections/customers.js';
import { customerStatement, discountReport, revenueByCategory, taxReport } from '../reports/reports.js';
import { searchOrders } from '../search/search.js';
import { authorize } from './permissions.js';

/** Each route names the permission it needs and picks the fields it passes on. */
const ROUTES = {
  'orders.get': ['orders.read', (ctx, who, body) => getOrder(ctx, who.tenantId, body.orderId)],
  'orders.search': ['orders.search', (ctx, who, body) => searchOrders(ctx, who.tenantId, body.filter)],
  'orders.place': ['orders.place', (ctx, who, { customerId, currency, lines, discount, discounts, channel, shipping, idempotencyKey }) =>
    placeOrder(ctx, { ...who, customerId, currency, lines, discount, discounts, channel, shipping, idempotencyKey })],
  'orders.refund': ['orders.refund', (ctx, who, { orderId, idempotencyKey }) => refundOrder(ctx, { ...who, orderId, idempotencyKey })],
  'reports.revenue': ['reports.read', (ctx, who, { currency, from, to }) => revenueByCategory(ctx, who.tenantId, { currency, from, to })],
  'reports.tax': ['reports.read', (ctx, who, { currency, from, to }) => taxReport(ctx, who.tenantId, { currency, from, to })],
  'reports.statement': ['reports.read', (ctx, who, { customerId, currency, from, to }) => customerStatement(ctx, who.tenantId, customerId, { currency, from, to })],
  'reports.discounts': ['reports.read', (ctx, who, { currency, from, to }) => discountReport(ctx, who.tenantId, { currency, from, to })],
  'reports.customers': ['reports.read', (ctx, who) => customerTotals(ctx, who.tenantId)],
};

export async function handle(ctx, { user, route, body = {} }) {
  const [permission, run] = ROUTES[route] ?? fail('NOT_FOUND', `No route ${route}`);
  authorize(user, permission);
  return run(ctx, { tenantId: user.tenantId, actor: user.id }, body);
}
