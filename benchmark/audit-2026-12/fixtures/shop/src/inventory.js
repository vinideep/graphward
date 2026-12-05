import { db } from "./db.js";

export function available(sku) {
  return db.stock.get(sku) ?? 0;
}

export function reserve(lines) {
  for (const line of lines) {
    db.stock.set(line.sku, available(line.sku) - line.qty);
  }
}

export function release(lines) {
  for (const line of lines) db.stock.set(line.sku, available(line.sku) + line.qty);
}
