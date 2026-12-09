import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { db } from "../db.js";

export function exportReport(user, { name }) {
  if (user.role !== "admin") return { status: 403, body: { error: "Forbidden" } };
  const csv = [...db.orders.values()].map(order => `${order.id},${order.totalCents}`).join("\n");
  writeFileSync(`/tmp/${name}.csv`, csv);
  execSync(`gzip -f /tmp/${name}.csv`);
  return { status: 200, body: { file: `/tmp/${name}.csv.gz` } };
}
