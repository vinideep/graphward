// Shared helpers for the triage routing corpus (TKT-026).
import { createHash } from "node:crypto";

export const LANES = ["answer", "direct", "spec", "clarify", "plan"];

/** Lanes a prediction may take and still count as right: the label plus any listed alternatives. */
export const acceptable = (item) => [item.lane, ...(item.alsoOk ?? [])];

/**
 * Hash of the held-out half: id, labels and prompt of every held-out item, sorted by id.
 * Any edit to a held-out item changes it, so the runner refuses a corpus whose held-out half moved.
 */
export function heldOutHash(items) {
  const canonical = items
    .filter((item) => item.split === "heldout")
    .map(({ id, lane, alsoOk, prompt }) => [id, lane, alsoOk ?? [], prompt])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Split decided by a hash of the id, per lane, so neither half is picked by hand: items of one lane
 * are ordered by sha256(id) and alternate between tune and held-out.
 */
export function assignSplits(items) {
  const order = (id) => createHash("sha256").update(id).digest("hex");
  for (const lane of LANES) {
    items.filter((item) => item.lane === lane)
      .sort((a, b) => (order(a.id) < order(b.id) ? -1 : 1))
      .forEach((item, index) => { item.split = index % 2 === 0 ? "heldout" : "tune"; });
  }
  return items;
}
