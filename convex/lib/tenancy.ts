import type { Doc, Id } from "../_generated/dataModel";
import { appError } from "./errors";

type HasOrg = { org: Doc<"organizations"> | null };

/**
 * After `ctx.db.get(id)` on a tenant table, call this before using the row.
 * Missing rows and rows of other orgs both throw: NOT_FOUND / FORBIDDEN.
 * Works with org wrappers (ctx.org) and staff wrappers called with an orgId.
 */
export function assertSameOrg<T extends { orgId: Id<"organizations"> }>(
  ctx: HasOrg,
  doc: T | null,
): asserts doc is T {
  if (doc === null) throw appError("NOT_FOUND", "Not found");
  if (!ctx.org) throw appError("FORBIDDEN", "No organization selected");
  if (doc.orgId !== ctx.org._id) throw appError("FORBIDDEN", "Belongs to another organization");
}

/** Require one of the given membership roles (org wrappers). */
export function requireRole(
  ctx: { role: Doc<"memberships">["role"] },
  ...roles: Array<Doc<"memberships">["role"]>
): void {
  if (!roles.includes(ctx.role)) throw appError("FORBIDDEN", `Requires role: ${roles.join(" or ")}`);
}
