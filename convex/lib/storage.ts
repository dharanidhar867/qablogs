import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { appError } from "./errors";

/**
 * Large-text helpers (CONVENTIONS §4). File storage writes and reads are only
 * available in actions; mutations keep the returned id on the row.
 */
export async function putText(ctx: ActionCtx, text: string, contentType = "text/plain;charset=utf-8") {
  return await ctx.storage.store(new Blob([text], { type: contentType }));
}

export async function getText(ctx: ActionCtx, storageId: Id<"_storage">): Promise<string> {
  const blob = await ctx.storage.get(storageId);
  if (!blob) throw appError("NOT_FOUND", `Stored file ${storageId} not found`);
  return await blob.text();
}
