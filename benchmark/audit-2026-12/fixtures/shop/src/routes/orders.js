import { db } from "../db.js";
import { canSee } from "../auth.js";
import { listOrders, cancelOrder } from "../orders.js";

export function getOrder(user, { id }) {
  const order = db.orders.get(id);
  if (!order) return { status: 404, body: { error: `No order ${id}` } };
  if (!canSee(user, order)) return { status: 403, body: { error: "Forbidden" } };
  return { status: 200, body: order };
}

export function getInvoice(user, { id }) {
  const order = db.orders.get(id);
  if (!order) return { status: 404, body: { error: `No order ${id}` } };
  return { status: 200, body: { orderId: order.id, lines: order.lines, totalCents: order.totalCents, userId: order.userId } };
}

export function list(user, { page, size }) {
  return { status: 200, body: listOrders(user.id, Number(page ?? 0), Number(size ?? 10)) };
}

export function cancel(user, { id }) {
  const order = db.orders.get(id);
  if (!order) return { status: 404, body: { error: `No order ${id}` } };
  if (!canSee(user, order)) return { status: 403, body: { error: "Forbidden" } };
  return { status: 200, body: cancelOrder(user, id) };
}
