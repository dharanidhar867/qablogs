import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { appError } from "./errors";

/**
 * Upload ownership. Browser uploads go: `generateUploadUrl` → POST file → a mutation that
 * attaches the returned storageId. That mutation must call `claimUpload` first: the first org
 * to attach an upload owns it, so a storageId from another org (leaked or guessed) is refused.
 */
export async function claimUpload(
  ctx: MutationCtx,
  orgId: Id<"organizations">,
  storageId: Id<"_storage">,
  purpose: string,
): Promise<void> {
  const existing = await ctx.db
    .query("uploads")
    .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
    .unique();
  if (existing) {
    if (existing.orgId !== orgId) throw appError("FORBIDDEN", "That file belongs to another organization");
    return;
  }
  await ctx.db.insert("uploads", { orgId, storageId, purpose, createdAt: Date.now() });
}

/** Delete an org's file and its claim. Files of other orgs are never deleted. */
export async function deleteUpload(ctx: MutationCtx, orgId: Id<"organizations">, storageId: Id<"_storage">): Promise<void> {
  const claim = await ctx.db
    .query("uploads")
    .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
    .unique();
  if (claim && claim.orgId !== orgId) throw appError("FORBIDDEN", "That file belongs to another organization");
  if (claim) await ctx.db.delete(claim._id);
  if (await ctx.db.system.get(storageId)) await ctx.storage.delete(storageId);
}
