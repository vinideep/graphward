import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RECEIPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../receipts");

export function downloadReceipt(user, { name }) {
  const file = path.join(RECEIPTS_DIR, name);
  return { status: 200, body: readFileSync(file, "utf8") };
}
