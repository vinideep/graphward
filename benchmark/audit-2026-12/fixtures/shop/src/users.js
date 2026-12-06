import { db, audit } from "./db.js";

// Orders are kept when a user is deleted: invoices must be retained for 7 years.
export function deleteUser(actor, userId) {
  db.users.delete(userId);
  audit(actor, "delete-user", userId);
}
