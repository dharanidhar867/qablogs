import { appError } from "../../lib/errors";
import { EMBEDDING_DIMENSIONS } from "../schema";

/**
 * M06.3 OpenRouter client for embeddings and rerank (openrouter.ai/docs, read Dec 2026). Plain
 * fetch, no SDK; runs in the default Convex runtime. Callers run inside `embedPool` (M02).
 * LLM calls never come here: they go through the M01 gateway (concentrate.ai).
 *
 * - embed:  POST /api/v1/embeddings { model, input: string[], input_type, provider }
 *           → { data: [{ index, embedding }], model, usage: { prompt_tokens, total_tokens, cost } }
 * - rerank: POST /api/v1/rerank { model, query, documents: string[], top_n, provider }
 *           → { results: [{ index, relevance_score }], usage: { total_tokens, cost } }
 * - key:    GET  /api/v1/key → { data: { label, limit, limit_remaining, usage, ... } }
 * - errors: { error: { code, message, metadata?: { error_type } } }; 429/503 (and 402 with
 *           Retry-After) are worth retrying, other 402s are not.
 *
 * `usage.cost` is in OpenRouter credits, which are US dollars.
 * `provider.data_collection: "deny"` keeps client content away from providers that train on or
 * store prompts.
 */

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** Texts per embeddings request (the docs give no limit; Voyage's own API caps at 128). */
export const EMBED_BATCH_SIZE = 128;

export type EmbedInputType = "document" | "query";

export type VendorUsage = { tokens: number; costUsd: number };

export type EmbedResult = VendorUsage & { vectors: number[][]; model: string; calls: number };

export type RerankResult = VendorUsage & { results: Array<{ index: number; score: number }>; model: string };

export type KeyInfo = { label: string; limitUsd: number | null; limitRemainingUsd: number | null; usageUsd: number; isFreeTier: boolean };

type Opts = { fetchImpl?: typeof fetch; timeoutMs?: number };

export function openRouterConfigured(): boolean {
  return Boolean(process.env.OPENROUTER_API_KEY);
}

const PROVIDER_PREFS = { data_collection: "deny" } as const;

function retryAfterMs(res: Response, fallbackMs: number): number {
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s, 120) * 1000 : fallbackMs;
}

async function call(method: "GET" | "POST", path: string, body: unknown, opts: Opts): Promise<unknown> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw appError("CONFIG_MISSING", "OPENROUTER_API_KEY is not set on this deployment");
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${OPENROUTER_BASE_URL}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
  } catch (e) {
    throw appError("VENDOR_ERROR", `OpenRouter request failed: ${String(e)}`, true);
  }
  const json = (await res.json().catch(() => ({}))) as {
    error?: { code?: number; message?: string; metadata?: { error_type?: string; limit_source?: string } };
  };
  if (res.ok && !json.error) return json;

  const err = json.error ?? {};
  const type = err.metadata?.error_type;
  const msg = `OpenRouter ${res.status}${type ? ` ${type}` : ""}: ${err.message ?? res.statusText}`;
  const status = res.ok ? (err.code ?? 500) : res.status;
  if (status === 429) throw appError("VENDOR_RATE_LIMIT", msg, true, retryAfterMs(res, 10_000));
  if (status === 401) throw appError("VENDOR_AUTH", msg);
  if (status === 402) {
    // With Retry-After it's a momentary in-flight budget limit; without, credits are spent.
    if (res.headers.get("retry-after")) throw appError("VENDOR_RATE_LIMIT", msg, true, retryAfterMs(res, 5_000));
    throw appError("INSUFFICIENT_CREDITS", msg);
  }
  if (status === 503) throw appError("VENDOR_ERROR", msg, true, retryAfterMs(res, 10_000));
  if ([408, 500, 502, 504, 524, 529].includes(status)) throw appError("VENDOR_ERROR", msg, true);
  throw appError("VENDOR_ERROR", msg);
}

const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

/** Embeds one request's worth of texts (≤ EMBED_BATCH_SIZE). */
async function embedOnce(texts: string[], model: string, inputType: EmbedInputType, opts: Opts): Promise<EmbedResult> {
  const json = (await call("POST", "/embeddings", { model, input: texts, input_type: inputType, provider: PROVIDER_PREFS }, opts)) as {
    data?: Array<{ index?: number; embedding?: unknown }>;
    model?: string;
    usage?: { total_tokens?: number; prompt_tokens?: number; cost?: number };
  };
  const data = json.data ?? [];
  if (data.length !== texts.length) {
    throw appError("VENDOR_ERROR", `OpenRouter returned ${data.length} embeddings for ${texts.length} inputs`, true);
  }
  const vectors: number[][] = new Array(texts.length);
  for (const [pos, d] of data.entries()) {
    const i = typeof d.index === "number" ? d.index : pos;
    const e = d.embedding;
    if (!Array.isArray(e) || !e.every((x) => typeof x === "number")) {
      throw appError("VENDOR_ERROR", "OpenRouter returned an embedding that is not a number array");
    }
    if (e.length !== EMBEDDING_DIMENSIONS) {
      // A model with the wrong size can't go in the 1024-dim index: a settings mistake, not transient.
      throw appError("VALIDATION_FAILED", `Embedding model ${model} returned ${e.length} dimensions; ${EMBEDDING_DIMENSIONS} are required`);
    }
    vectors[i] = e as number[];
  }
  if (vectors.some((x) => !x)) throw appError("VENDOR_ERROR", "OpenRouter embeddings response is missing an index", true);
  return {
    vectors,
    model: json.model ?? model,
    tokens: num(json.usage?.total_tokens ?? json.usage?.prompt_tokens),
    costUsd: num(json.usage?.cost),
    calls: 1,
  };
}

/**
 * Embeds texts in order, EMBED_BATCH_SIZE per request. Use `inputType: "document"` for chunks and
 * inventory rows, `"query"` for searches (Voyage embeds the two sides differently).
 */
export async function embed(texts: string[], args: { model: string; inputType: EmbedInputType } & Opts): Promise<EmbedResult> {
  const { model, inputType, ...opts } = args;
  if (texts.some((t) => !t.trim())) throw appError("INVALID_ARGUMENT", "Cannot embed an empty text");
  const out: EmbedResult = { vectors: [], model, tokens: 0, costUsd: 0, calls: 0 };
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const r = await embedOnce(texts.slice(i, i + EMBED_BATCH_SIZE), model, inputType, opts);
    out.vectors.push(...r.vectors);
    out.model = r.model;
    out.tokens += r.tokens;
    out.costUsd += r.costUsd;
    out.calls += 1;
  }
  return out;
}

/** Scores documents against a query; results are sorted by score, highest first. */
export async function rerank(
  query: string,
  documents: string[],
  args: { model: string; topN?: number } & Opts,
): Promise<RerankResult> {
  const { model, topN, ...opts } = args;
  if (documents.length === 0) return { results: [], model, tokens: 0, costUsd: 0 };
  const json = (await call(
    "POST",
    "/rerank",
    { model, query, documents, top_n: Math.min(topN ?? documents.length, documents.length), provider: PROVIDER_PREFS },
    opts,
  )) as { results?: Array<{ index?: unknown; relevance_score?: unknown }>; model?: string; usage?: { total_tokens?: number; cost?: number } };
  const results = (json.results ?? [])
    .filter((r) => typeof r.index === "number" && r.index >= 0 && r.index < documents.length && typeof r.relevance_score === "number")
    .map((r) => ({ index: r.index as number, score: r.relevance_score as number }))
    .sort((a, b) => b.score - a.score);
  return { results, model: json.model ?? model, tokens: num(json.usage?.total_tokens), costUsd: num(json.usage?.cost) };
}

/** The key's label and spend, to check the key works (admin health). */
export async function keyInfo(opts: Opts = {}): Promise<KeyInfo> {
  const json = (await call("GET", "/key", undefined, opts)) as {
    data?: { label?: string; limit?: number | null; limit_remaining?: number | null; usage?: number; is_free_tier?: boolean };
  };
  const d = json.data ?? {};
  return {
    label: d.label ?? "",
    limitUsd: d.limit ?? null,
    limitRemainingUsd: d.limit_remaining ?? null,
    usageUsd: num(d.usage),
    isFreeTier: Boolean(d.is_free_tier),
  };
}
