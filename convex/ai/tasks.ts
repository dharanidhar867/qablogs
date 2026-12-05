/**
 * Every AI task in the system and its default route (architecture §8.2, adapted to concentrate.ai).
 * Defaults apply until an admin saves a modelRoutes row for the task/tier.
 *
 * Provider order: Anthropic first (the only route with both prompt caching and native json_schema
 * for all three models), then Bedrock (caches; json_schema for Haiku/Sonnet), then Azure
 * (json_schema, no caching). Opus 5.5 has no json_schema on Bedrock, so it's excluded there.
 */

export const TASKS = [
  "smoke_test",
  "url_classify",
  "pdf_transcribe",
  "page_summary",
  "chunk_context",
  "fact_extract",
  "profile_synthesis",
  "inventory_summary",
  "keyword_seeds",
  "keyword_relevance",
  "cluster_name",
  "topic_plan",
  "duplicate_intent",
  "brief",
  "draft",
  "revise",
  "meta_generate",
  "faq_generate",
  "image_brief",
  "image_qc_alt",
  "claim_extract",
  "claim_verify",
  "editorial_judge",
  "ymyl_judge",
  "report_narrative",
] as const;

export type TaskName = (typeof TASKS)[number];
export type Tier = "any" | "standard" | "advanced";
export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type RouteConfig = {
  task: TaskName;
  tier: Tier;
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  mode: "sync" | "stream";
  providers: string[];
  fallbackModels: string[];
  timeoutMs: number;
};

export const MODELS = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
} as const;

/** Provider preference per model (see header comment). */
export const PROVIDERS_FOR: Record<string, string[]> = {
  [MODELS.haiku]: ["anthropic", "bedrock", "azure"],
  [MODELS.sonnet]: ["anthropic", "bedrock", "azure"],
  [MODELS.opus]: ["anthropic", "azure"],
};

const MIN = 60_000;

function route(
  task: TaskName,
  tier: Tier,
  model: string,
  effort: Effort,
  maxOutputTokens: number,
  mode: "sync" | "stream" = "sync",
  timeoutMs = 3 * MIN,
): RouteConfig {
  return { task, tier, model, effort, maxOutputTokens, mode, providers: PROVIDERS_FOR[model] ?? [], fallbackModels: [], timeoutMs };
}

const { haiku, sonnet, opus } = MODELS;

/** Starting defaults. Validate with evals (M18) before locking. */
export const DEFAULT_ROUTES: RouteConfig[] = [
  route("smoke_test", "any", haiku, "low", 2_000),
  route("url_classify", "any", haiku, "low", 8_000),
  route("pdf_transcribe", "any", haiku, "low", 64_000, "stream", 8 * MIN),
  route("page_summary", "any", haiku, "low", 4_000),
  route("chunk_context", "any", haiku, "low", 1_000),
  route("fact_extract", "any", haiku, "medium", 8_000),
  route("profile_synthesis", "any", opus, "high", 32_000, "stream", 8 * MIN),
  route("inventory_summary", "any", haiku, "low", 8_000),
  route("keyword_seeds", "any", sonnet, "medium", 8_000),
  route("keyword_relevance", "any", haiku, "low", 8_000),
  route("cluster_name", "any", haiku, "low", 2_000),
  route("topic_plan", "any", opus, "high", 32_000, "stream", 8 * MIN),
  route("duplicate_intent", "any", haiku, "low", 1_000),
  route("brief", "standard", sonnet, "high", 24_000, "stream", 6 * MIN),
  route("brief", "advanced", opus, "high", 24_000, "stream", 8 * MIN),
  route("draft", "standard", sonnet, "high", 32_000, "stream", 8 * MIN),
  route("draft", "advanced", opus, "high", 48_000, "stream", 9 * MIN),
  route("revise", "standard", sonnet, "high", 32_000, "stream", 8 * MIN),
  route("revise", "advanced", opus, "high", 48_000, "stream", 9 * MIN),
  route("meta_generate", "any", haiku, "low", 2_000),
  route("faq_generate", "any", haiku, "medium", 4_000),
  route("image_brief", "any", haiku, "low", 2_000),
  route("image_qc_alt", "any", haiku, "low", 2_000),
  route("claim_extract", "any", haiku, "low", 8_000),
  route("claim_verify", "standard", sonnet, "medium", 8_000),
  route("claim_verify", "advanced", opus, "high", 12_000),
  route("editorial_judge", "any", sonnet, "medium", 8_000),
  route("ymyl_judge", "any", opus, "high", 12_000),
  route("report_narrative", "any", haiku, "medium", 4_000),
];

/** Default route for a task/tier: exact tier, then "any". */
export function defaultRoute(task: TaskName, tier: Tier): RouteConfig | undefined {
  return (
    DEFAULT_ROUTES.find((r) => r.task === task && r.tier === tier) ??
    DEFAULT_ROUTES.find((r) => r.task === task && r.tier === "any")
  );
}

/** Seed prices (USD / 1M tokens, default tier) from GET /v1/models, Dec 2026. */
export const SEED_PRICES = [
  { model: haiku, input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
  { model: sonnet, input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  { model: opus, input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
];
