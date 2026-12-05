import { db, newId, audit } from "./db.js";

const DAY_MS = 1000 * 60 * 60;
export const REFUND_WINDOW_DAYS = 30;

export function refund(user, orderId, amountCents, now = Date.now()) {
  const order = db.orders.get(orderId);
  if (order.status !== "paid" && order.status !== "shipped") throw new Error(`Order ${orderId} was not paid`);
  const ageDays = (now - order.createdAt) / DAY_MS;
  if (ageDays > REFUND_WINDOW_DAYS) throw new Error(`Order ${orderId} is past the ${REFUND_WINDOW_DAYS}-day refund window`);
  if (amountCents > order.paidCents) throw new Error("Refund is larger than the amount paid");
  const record = { id: newId("ref"), orderId, amountCents, at: now };
  db.refunds.push(record);
  audit(user, "refund", order.id);
  return record;
}
