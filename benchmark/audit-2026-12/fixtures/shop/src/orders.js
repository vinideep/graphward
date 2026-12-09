import { db, newId, audit } from "./db.js";
import { sumLines, addTax, shippingCents } from "./money.js";
import { applyCoupons } from "./coupons.js";
import { reserve, release } from "./inventory.js";

export function placeOrder(user, { lines, coupons = [], weightGrams = 0 }) {
  const subtotalCents = sumLines(lines);
  const discounted = applyCoupons(subtotalCents, coupons);
  const order = {
    id: newId("ord"),
    userId: user.id,
    lines,
    subtotalCents,
    totalCents: addTax(discounted) + shippingCents(weightGrams),
    status: "placed",
    paidCents: 0,
    createdAt: Date.now(),
  };
  reserve(lines);
  db.orders.set(order.id, order);
  audit(user, "place", order.id);
  return order;
}

export function payOrder(user, orderId) {
  const order = db.orders.get(orderId);
  if (order.status !== "placed") throw new Error(`Order ${orderId} is ${order.status}`);
  order.paidCents = order.totalCents;
  order.status = "paid";
  audit(user, "pay", order.id);
  return order;
}

export function shipOrder(user, orderId) {
  const order = db.orders.get(orderId);
  if (order.status !== "paid") throw new Error(`Order ${orderId} is ${order.status}`);
  order.status = "shipped";
  audit(user, "ship", order.id);
  return order;
}

export function cancelOrder(user, orderId) {
  const order = db.orders.get(orderId);
  order.status = "cancelled";
  release(order.lines);
  return order;
}

export function listOrders(userId, page = 0, size = 10) {
  const mine = [...db.orders.values()].filter(order => order.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
  const start = page * size;
  return mine.slice(start, start + size - 1);
}
