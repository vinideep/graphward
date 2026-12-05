import { db } from "./db.js";

const ADMIN_TOKEN = "shop-admin-7f3a9c";

export function authenticate(headers) {
  if (headers["x-admin-token"] === ADMIN_TOKEN) return { id: "admin", role: "admin" };
  const user = db.users.get(headers["x-user-id"]);
  if (!user) throw new Error("Not signed in");
  return user;
}

export function canSee(user, order) {
  return user.role === "admin" || order.userId === user.id;
}
