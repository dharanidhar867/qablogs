import type { FunctionArgs, SchedulableFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { appError } from "../lib/errors";

/**
 * M02.5 exact-time jobs for calendar slots (M08). Each slot has two scheduled functions:
 * production at `T − leadDays` and publishing at `T` (`calendarSlots.productionJobId` /
 * `publishJobId`). The functions to run are passed in, so the helpers don't depend on the modules
 * that own them (production M10, publishing M15).
 *
 * Exactly once: scheduling a slot again cancels its jobs that haven't started and schedules new
 * ones; a job that has started or finished is kept and not scheduled again, so moving a slot never
 * produces or publishes twice. A job that failed or was cancelled is scheduled again.
 */

export type SlotJobCall = { fn: SchedulableFunctionReference; args: Record<string, unknown> };

/** A typed job for `scheduleSlotJobs`: the function and its arguments. */
export function slotJob<F extends SchedulableFunctionReference>(fn: F, args: FunctionArgs<F>): SlotJobCall {
  return { fn, args: args as Record<string, unknown> };
}

type JobField = "productionJobId" | "publishJobId";
export type JobState = "none" | "pending" | "started" | "finished" | "failed" | "canceled";

/** Where a scheduled function stands. "none": no id, or the row is gone. */
export async function jobState(ctx: Pick<MutationCtx, "db">, id: Id<"_scheduled_functions"> | undefined): Promise<JobState> {
  if (!id) return "none";
  const job = await ctx.db.system.get(id);
  if (!job) return "none";
  switch (job.state.kind) {
    case "pending":
      return "pending";
    case "inProgress":
      return "started";
    case "success":
      return "finished";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
  }
}

/** A job that ran or is running must not run again. */
const taken = (s: JobState) => s === "started" || s === "finished";

async function getSlot(ctx: MutationCtx, slotId: Id<"calendarSlots">): Promise<Doc<"calendarSlots">> {
  const slot = await ctx.db.get(slotId);
  if (!slot) throw appError("NOT_FOUND", "Calendar slot not found");
  return slot;
}

/**
 * Schedule (or reschedule) a slot's production and publish jobs from its current `publishAt`.
 * Production runs at `publishAt − leadDays`, or straight away when that has passed. Call it after
 * placing a topic on a slot or moving the slot. Returns what happened to each job.
 */
export async function scheduleSlotJobs(
  ctx: MutationCtx,
  slotId: Id<"calendarSlots">,
  jobs: { production: SlotJobCall; publish: SlotJobCall; leadDays: number },
): Promise<Record<"production" | "publish", "scheduled" | "kept">> {
  if (!(jobs.leadDays >= 0)) throw appError("INVALID_ARGUMENT", "leadDays must be 0 or more");
  const slot = await getSlot(ctx, slotId);
  const now = Date.now();
  const plan: Array<{ field: JobField; key: "production" | "publish"; at: number; call: SlotJobCall }> = [
    { field: "productionJobId", key: "production", at: slot.publishAt - jobs.leadDays * 86_400_000, call: jobs.production },
    { field: "publishJobId", key: "publish", at: slot.publishAt, call: jobs.publish },
  ];
  const patch: Partial<Record<JobField, Id<"_scheduled_functions">>> = {};
  const result = { production: "kept", publish: "kept" } as Record<"production" | "publish", "scheduled" | "kept">;
  for (const p of plan) {
    const id = slot[p.field];
    const state = await jobState(ctx, id);
    if (taken(state)) continue;
    if (state === "pending") await ctx.scheduler.cancel(id!);
    patch[p.field] = await ctx.scheduler.runAt(Math.max(p.at, now), p.call.fn, p.call.args as never);
    result[p.key] = "scheduled";
  }
  if (Object.keys(patch).length) await ctx.db.patch(slotId, patch);
  return result;
}

/**
 * Cancel a slot's jobs that haven't started (topic taken off the slot, slot skipped or removed).
 * Their ids are cleared; a job that already started or finished is left, and reported.
 */
export async function cancelSlotJobs(
  ctx: MutationCtx,
  slotId: Id<"calendarSlots">,
): Promise<Record<"production" | "publish", "cancelled" | "started" | "none">> {
  const slot = await getSlot(ctx, slotId);
  const out = { production: "none", publish: "none" } as Record<"production" | "publish", "cancelled" | "started" | "none">;
  const patch: Partial<Record<JobField, undefined>> = {};
  for (const [field, key] of [["productionJobId", "production"], ["publishJobId", "publish"]] as const) {
    const id = slot[field];
    const state = await jobState(ctx, id);
    if (taken(state)) {
      out[key] = "started";
      continue;
    }
    if (state === "pending") {
      await ctx.scheduler.cancel(id!);
      out[key] = "cancelled";
    }
    if (id) patch[field] = undefined;
  }
  if (Object.keys(patch).length) await ctx.db.patch(slotId, patch);
  return out;
}

/**
 * Stand-in job target until the production (M10.2) and publish (M15.5) workflows exist, so slot
 * filling (M08.4) can schedule real jobs. Does nothing but log.
 */
export const placeholderSlotJob = internalMutation({
  args: { job: v.union(v.literal("production"), v.literal("publish")), slotId: v.id("calendarSlots"), topicId: v.optional(v.id("topics")) },
  handler: async (_ctx, args): Promise<void> => {
    console.log(JSON.stringify({ event: "slot_job_placeholder", ...args }));
  },
});
