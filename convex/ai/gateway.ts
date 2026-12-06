import { v } from "convex/values";
import type { z } from "zod";
import { toJSONSchema } from "zod";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { appError, isAppError } from "../lib/errors";
import {
  extractResult,
  postResponses,
  type ConcentrateRequest,
  type ConcentrateResponse,
  type InputMessage,
} from "./concentrate";
import { buildInput, withSchemaInstruction, type Attachment, type PromptDef } from "./prompts";
import { smokeTestCachedPrompt, smokeTestPrompt, smokeTestSchema } from "./prompts/smokeTest";
import type { Tier } from "./tasks";

/**
 * The AI Gateway (M01). Every model call in the system goes through `runAi`, called from an
 * action. It resolves the route, checks the kill switch and budget, builds the request, calls
 * concentrate.ai, validates structured output (one repair attempt), retries once on hitting the
 * length cap, maps refusals, and logs every attempt with its real cost to `aiRuns`.
 */

export type RunInput<V, T> = {
  prompt: PromptDef<V>;
  vars: V;
  /** Structured output. Without it the result is plain text. */
  schema?: z.ZodType<T>;
  tier?: Tier;
  attachments?: Attachment[];
  context: { orgId?: Id<"organizations">; siteId?: string; postId?: string };
  /** Override the route's output cap (rarely needed). */
  maxOutputTokens?: number;
  /** Override the route's mode (health checks). */
  mode?: "sync" | "stream";
};

export type RunResult<T> = {
  output: T;
  text: string;
  runId: Id<"aiRuns">;
  model: string;
  servedModel: string | null;
  costUsd: number;
  attempts: number;
};

const MAX_OUTPUT_CAP = 128_000;
const MAX_IN_CALL_WAIT_MS = 30_000;

/** JSON Schema for a zod schema, in the shape concentrate's `text.format` expects. */
export function jsonSchemaFor(schema: z.ZodType): object {
  const json = toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/** Strip ```json fences that fallback (non-native) providers sometimes add. */
export function stripFences(text: string): string {
  const t = text.trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1] : t;
}

/** A provider refused to compile the json_schema grammar ("The compiled grammar is too large…"). */
export function isGrammarTooLarge(e: unknown): boolean {
  return isAppError(e) && e.data.code === "VENDOR_ERROR" && /compiled grammar is too large/i.test(e.data.message);
}

function schemaName(task: string): string {
  return task.replace(/[^a-zA-Z0-9_.-]/g, "_");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Claude limits via concentrate: ≤ 100 images and ≤ 32 MB of attachments per request; data URLs only. */
export const ATTACHMENT_LIMITS = { maxImages: 100, maxTotalBytes: 32 * 1024 * 1024 };
const DATA_URL = /^data:(application\/pdf|image\/(png|jpeg|gif|webp));base64,/;

export function checkAttachments(attachments: Attachment[]): void {
  const images = attachments.filter((a) => a.kind === "image").length;
  if (images > ATTACHMENT_LIMITS.maxImages) {
    throw appError("INVALID_ARGUMENT", `Too many images (${images} > ${ATTACHMENT_LIMITS.maxImages})`);
  }
  let bytes = 0;
  for (const a of attachments) {
    const m = a.dataUrl.match(DATA_URL);
    if (!m || (a.kind === "pdf") !== (m[1] === "application/pdf")) {
      throw appError("INVALID_ARGUMENT", "Attachments must be base64 data URLs: PDF, PNG, JPEG, GIF or WebP");
    }
    bytes += Math.floor(((a.dataUrl.length - m[0].length) * 3) / 4);
  }
  if (bytes > ATTACHMENT_LIMITS.maxTotalBytes) {
    throw appError("INVALID_ARGUMENT", `Attachments too large (${Math.round(bytes / 1048576)} MB > 32 MB)`);
  }
}

/** Call concentrate with short in-call retries for transient errors. */
async function callWithRetries(body: ConcentrateRequest, apiKey: string, timeoutMs: number, maxRetries: number) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await postResponses(body, { apiKey, timeoutMs });
    } catch (e) {
      if (!isAppError(e) || !e.data.retryable || attempt >= maxRetries) throw e;
      const backoff = Math.min(1000 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250);
      const wait = e.data.retryAfterMs ?? backoff;
      // Long waits belong to the workpool's retry, not a blocked action.
      if (wait > MAX_IN_CALL_WAIT_MS) throw e;
      await sleep(wait);
    }
  }
}

function tokensOf(resp: ConcentrateResponse) {
  const u = resp.usage ?? {};
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    reasoning: u.output_tokens_details?.reasoning_tokens ?? 0,
    cacheRead: u.input_tokens_details?.cached_tokens ?? 0,
    cacheWrite: u.input_tokens_details?.cache_write_tokens ?? 0,
  };
}

export async function runAi<V, T = string>(ctx: ActionCtx, input: RunInput<V, T>): Promise<RunResult<T>> {
  const apiKey = process.env.CONCENTRATE_API_KEY;
  if (!apiKey) throw appError("CONFIG_MISSING", "CONCENTRATE_API_KEY is not set on this deployment");

  const { prompt, vars, schema, context } = input;
  const tier = input.tier ?? "any";
  checkAttachments(input.attachments ?? []);
  let messages: InputMessage[] = buildInput(prompt, vars, input.attachments);
  const estimatedInputTokens = Math.ceil(JSON.stringify(messages).length / 4);

  const pre = await ctx.runQuery(internal.ai.internal.preflight, {
    task: prompt.task,
    tier,
    orgId: context.orgId,
    estimatedInputTokens,
  });
  if ("error" in pre) throw appError("INVALID_ARGUMENT", pre.error ?? "Invalid AI task");
  if (pre.killSwitch) throw appError("AI_DISABLED", "AI calls are disabled (ai.killSwitch)");
  if (!pre.budget.ok) throw appError("BUDGET_EXCEEDED", pre.budget.reason);

  const route = { ...pre.route, mode: input.mode ?? pre.route.mode };
  let maxOutputTokens = Math.min(input.maxOutputTokens ?? route.maxOutputTokens, MAX_OUTPUT_CAP);
  let repairsLeft = pre.maxRepairAttempts;
  let lengthRetryUsed = false;
  const jsonSchema = schema ? jsonSchemaFor(schema) : undefined;
  const format = jsonSchema
    ? ({ type: "json_schema", name: schemaName(prompt.task), schema: jsonSchema, strict: true } as const)
    : undefined;
  // Native json_schema unless the prompt opts out; flips to the prompt route if a provider rejects
  // the compiled grammar as too large (deterministic, so retrying natively can't help).
  let nativeFormat = prompt.structuredOutput !== "prompt";
  if (jsonSchema && !nativeFormat) messages = withSchemaInstruction(messages, jsonSchema);

  const base = {
    orgId: context.orgId,
    siteId: context.siteId,
    postId: context.postId,
    task: prompt.task,
    tier,
    promptVersion: `${prompt.task}@${prompt.version}`,
    model: route.model,
    effort: route.effort,
    mode: route.mode,
  };

  for (let attempt = 1; ; attempt++) {
    const body: ConcentrateRequest = {
      model: route.model,
      input: messages,
      max_output_tokens: maxOutputTokens,
      reasoning: { effort: route.effort },
      ...(format && nativeFormat ? { text: { format } } : {}),
      ...(route.mode === "stream" ? { stream: true } : {}),
      metadata: { task: prompt.task, promptVersion: prompt.version, ...(context.orgId ? { orgId: context.orgId } : {}) },
      ...(context.orgId ? { safety_identifier: context.orgId } : {}),
      routing: {
        provider: route.providers.length ? { whitelist: route.providers, fallbacks: route.providers } : undefined,
        ...(route.fallbackModels.length ? { model: { fallbacks: route.fallbackModels } } : {}),
      },
    };

    const started = Date.now();
    let resp: ConcentrateResponse;
    try {
      resp = await callWithRetries(body, apiKey, route.timeoutMs, pre.maxRetries);
    } catch (e) {
      await ctx.runMutation(internal.ai.internal.logRun, {
        ...base,
        attempt,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0,
        costSource: "none",
        latencyMs: Date.now() - started,
        outcome: "error",
        errorCode: isAppError(e) ? e.data.code : "UNKNOWN",
        error: (isAppError(e) ? e.data.message : String(e)).slice(0, 1000),
      });
      if (jsonSchema && nativeFormat && isGrammarTooLarge(e)) {
        nativeFormat = false;
        messages = withSchemaInstruction(messages, jsonSchema);
        continue;
      }
      throw e;
    }

    const latencyMs = Date.now() - started;
    const tokens = tokensOf(resp);
    const reported = resp.cost?.total;
    const costUsd =
      typeof reported === "number"
        ? reported
        : pre.price
          ? ((tokens.input - tokens.cacheRead) * pre.price.input +
              tokens.cacheRead * pre.price.cacheRead +
              tokens.output * pre.price.output) /
            1_000_000
          : 0;
    const costSource = typeof reported === "number" ? ("concentrate" as const) : pre.price ? ("estimate" as const) : ("none" as const);
    const { text, refusal } = extractResult(resp);
    const log = (outcome: "ok" | "refusal" | "max_tokens" | "invalid_output" | "error", extra: { errorCode?: string; error?: string } = {}) =>
      ctx.runMutation(internal.ai.internal.logRun, {
        ...base,
        servedModel: resp.model ?? undefined,
        attempt,
        tokens,
        costUsd,
        costSource,
        latencyMs,
        outcome,
        responseId: resp.id ?? undefined,
        ...extra,
      });

    if (resp.status === "failed") {
      const msg = `${resp.error?.code ?? "failed"}: ${resp.error?.message ?? ""}`;
      await log("error", { errorCode: resp.error?.code ?? "failed", error: msg.slice(0, 1000) });
      throw appError("VENDOR_ERROR", `Model call failed (${msg})`, true);
    }

    const reason = resp.incomplete_details?.reason;
    if (refusal !== null || (resp.status === "incomplete" && reason === "content_filter")) {
      await log("refusal", { errorCode: "MODEL_REFUSAL", error: (refusal ?? reason ?? "").slice(0, 1000) });
      throw appError("MODEL_REFUSAL", `The model declined this ${prompt.task} request`);
    }

    if (resp.status === "incomplete") {
      await log("max_tokens", { errorCode: reason ?? "incomplete" });
      if (reason === "max_output_tokens" && !lengthRetryUsed && maxOutputTokens < MAX_OUTPUT_CAP) {
        lengthRetryUsed = true;
        maxOutputTokens = Math.min(maxOutputTokens * 2, MAX_OUTPUT_CAP);
        continue;
      }
      throw appError("VALIDATION_FAILED", `Output was cut off (${reason ?? "incomplete"}) at ${maxOutputTokens} tokens`);
    }

    if (!schema) {
      const runId = await log("ok");
      return { output: text as T, text, runId, model: route.model, servedModel: resp.model ?? null, costUsd, attempts: attempt };
    }

    let problem: string;
    try {
      const parsed = schema.safeParse(JSON.parse(stripFences(text)));
      if (parsed.success) {
        const runId = await log("ok");
        return { output: parsed.data, text, runId, model: route.model, servedModel: resp.model ?? null, costUsd, attempts: attempt };
      }
      problem = parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
    } catch {
      problem = "the reply was not valid JSON";
    }

    await log("invalid_output", { errorCode: "INVALID_OUTPUT", error: problem.slice(0, 1000) });
    if (repairsLeft <= 0) throw appError("VALIDATION_FAILED", `Invalid ${prompt.task} output: ${problem}`);
    repairsLeft--;
    // Repair: keep the cached prefix, show the model its reply and what was wrong.
    messages = [
      ...messages,
      { role: "assistant", content: text },
      {
        role: "user",
        content: `Your reply did not match the required JSON schema (${problem}). Reply again with only the corrected JSON.`,
      },
    ];
  }
}

/** Health check through the full gateway path (used by the admin console and tests). */
export const smokeTest = internalAction({
  args: {
    a: v.optional(v.number()),
    b: v.optional(v.number()),
    stream: v.optional(v.boolean()),
    cached: v.optional(v.boolean()),
  },
  handler: async (ctx, { a = 2, b = 3, stream, cached }) => {
    const started = Date.now();
    const result = await runAi(ctx, {
      prompt: cached ? smokeTestCachedPrompt : smokeTestPrompt,
      vars: { a, b },
      schema: smokeTestSchema,
      context: {},
      ...(stream === undefined ? {} : { mode: stream ? "stream" : "sync" }),
    });
    return {
      ok: result.output.ok && result.output.sum === a + b,
      sum: result.output.sum,
      model: result.model,
      servedModel: result.servedModel,
      costUsd: result.costUsd,
      attempts: result.attempts,
      latencyMs: Date.now() - started,
    };
  },
});
