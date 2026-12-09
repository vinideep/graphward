import assert from "node:assert/strict";
import test from "node:test";
import { addTax, shippingCents } from "../src/money.js";

test("tax is added and rounded to the cent", () => {
  assert.equal(addTax(1000), 1200);
});

test("shipping is charged per started kilogram", () => {
  assert.equal(shippingCents(0), 0);
  assert.equal(shippingCents(1000), 500);
  assert.equal(shippingCents(1001), 1000);
});
