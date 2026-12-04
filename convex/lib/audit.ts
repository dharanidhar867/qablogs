import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type AuditCtx = MutationCtx & {
  user?: Doc<"users">;
  org?: Doc<"organizations"> | null;
};

/**
 * Record a change in auditLog (CONVENTIONS §7). Actor and org come from the wrapper
 * context when present; system changes (crons, webhooks) pass neither.
 */
export async function audit(
  ctx: AuditCtx,
  action: string,
  entity: string,
  entityId: string,
  before?: unknown,
  after?: unknown,
  orgId?: Id<"organizations">,
): Promise<void> {
  await ctx.db.insert("auditLog", {
    orgId: orgId ?? ctx.org?._id,
    actorId: ctx.user?._id,
    actor: ctx.user ? "user" : "system",
    action,
    entity,
    entityId,
    before,
    after,
    at: Date.now(),
  });
}
