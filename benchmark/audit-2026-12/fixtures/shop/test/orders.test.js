import assert from "node:assert/strict";
import test from "node:test";
import { db, reset } from "../src/db.js";
import { placeOrder, payOrder, shipOrder } from "../src/orders.js";

test("an order is placed, paid and shipped, and each step is audited", () => {
  reset();
  const user = { id: "u1", role: "customer" };
  db.stock.set("tea", 5);
  const order = placeOrder(user, { lines: [{ sku: "tea", priceCents: 1000, qty: 2 }] });
  assert.equal(order.totalCents, 2400);
  payOrder(user, order.id);
  shipOrder(user, order.id);
  assert.equal(order.status, "shipped");
  assert.equal(db.stock.get("tea"), 3);
  assert.deepEqual(db.auditLog.map(entry => entry.action), ["place", "pay", "ship"]);
});

test("an order cannot be shipped before it is paid", () => {
  reset();
  const user = { id: "u1", role: "customer" };
  const order = placeOrder(user, { lines: [{ sku: "tea", priceCents: 1000, qty: 1 }] });
  assert.throws(() => shipOrder(user, order.id), /is placed/);
});
