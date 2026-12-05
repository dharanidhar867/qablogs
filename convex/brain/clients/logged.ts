import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { isAppError } from "../../lib/errors";
import { embed, rerank, type EmbedInputType, type EmbedResult, type RerankResult } from "./openrouter";

/**
 * OpenRouter calls logged to `aiRuns` (tasks "embed" and "rerank", `costSource: "openrouter"`),
 * so embedding and rerank spend shows next to LLM spend in the cost dashboard (M01.8).
 */

type Scope = { orgId: Id<"organizations">; siteId?: Id<"sites"> };

async function logged<R extends { model: string; tokens: number; costUsd: number }>(
  ctx: ActionCtx,
  scope: Scope,
  task: "embed" | "rerank",
  model: string,
  call: () => Promise<R>,
): Promise<R> {
  const started = Date.now();
  const log = (outcome: "ok" | "error", r?: R, e?: unknown) =>
    ctx.runMutation(internal.ai.internal.logRun, {
      orgId: scope.orgId,
      siteId: scope.siteId,
      task,
      tier: "any",
      promptVersion: "-",
      model,
      servedModel: r?.model,
      effort: "none",
      mode: "sync",
      attempt: 1,
      tokens: { input: r?.tokens ?? 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: r?.costUsd ?? 0,
      costSource: r ? "openrouter" : "none",
      latencyMs: Date.now() - started,
      outcome,
      errorCode: e && isAppError(e) ? e.data.code : undefined,
      error: e ? String(isAppError(e) ? e.data.message : e).slice(0, 500) : undefined,
    });
  try {
    const r = await call();
    await log("ok", r);
    return r;
  } catch (e) {
    await log("error", undefined, e);
    throw e;
  }
}

/** Embeds texts (documents by default; `"query"` for searches) and logs the call. */
export function embedLogged(
  ctx: ActionCtx,
  scope: Scope,
  texts: string[],
  model: string,
  inputType: EmbedInputType = "document",
): Promise<EmbedResult> {
  return logged(ctx, scope, "embed", model, () => embed(texts, { model, inputType }));
}

/** Reranks documents against a query and logs the call. */
export function rerankLogged(
  ctx: ActionCtx,
  scope: Scope,
  query: string,
  documents: string[],
  args: { model: string; topN?: number },
): Promise<RerankResult> {
  return logged(ctx, scope, "rerank", args.model, () => rerank(query, documents, args));
}
