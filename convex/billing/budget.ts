import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * STUB until M16.5 (Billing & Usage). The AI Gateway (M01.6) calls this before every model call;
 * M16 replaces the body with the real monthly budget check (aiCostUsd + vendorCostUsd vs plan
 * budget + add-ons) without changing the signature.
 */
export async function checkBudget(
  ctx: QueryCtx,
  args: { orgId?: Id<"organizations">; estimateUsd: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  void ctx;
  void args;
  return { ok: true };
}
