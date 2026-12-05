import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * Typed defaults for every tunable (CONVENTIONS §6). A key must be listed here before it can be
 * stored in the settings table; modules add their keys as they are built.
 * Resolution order: site → org → plan → global row → this default.
 */
export const SETTINGS_DEFAULTS = {
  // M00
  "org.defaultAiBudgetUsd": 25,
  "auth.bootstrapAdminEmails": "",
  // M01 AI Gateway
  "ai.maxRepairAttempts": 1,
  /** In-call retries for rate limits / provider errors before failing to the workpool. */
  "ai.maxRetries": 2,
  "ai.budgetHardStop": true,
  /** Stops every model call (AI_DISABLED) when true. */
  "ai.killSwitch": false,
  // M02 Orchestration
  /**
   * Expected minutes per workflow stage, keyed `"<workflow>.<stage>"`, then `"<workflow>"`, then
   * `"default"`. The stuck sweeper flags a run whose stage has lasted longer than
   * `ops.stuckMultiplier` × this.
   */
  "ops.stageMinutes": { default: 60 } as Record<string, number>,
  "ops.stuckMultiplier": 2,
  /** When true, the stuck sweeper restarts a stuck workflow from its last unfinished step. */
  "ops.autoRestart": false,
  /** Finished workflows' step journals are deleted after this many days (the run row is kept). */
  "ops.workflowRetentionDays": 30,
  // M03 Onboarding
  /** Websites one org may add (resolve per plan/org to raise it). */
  "sites.maxPerOrg": 3,
  // M04 Website Ingestion
  "crawl.pageBudget": 150,
  "crawl.maxDiscovery": 5000,
  "crawl.perDomainRps": 1,
  "crawl.tier3Enabled": false,
  "crawl.rawHtmlRetentionDays": 30,
  /** Newest blog posts fetched with their body; older ones are kept title-only for the inventory. */
  "crawl.blogPostsWithBody": 50,
  /** Most URLs the LLM classifies per run (200 per call); the rest become "other". */
  "crawl.llmClassifyMax": 600,
  /** Pages the breadth-first fallback fetches to find links (sites with no sitemap and no Firecrawl). */
  "crawl.bfsMaxPages": 100,
  /** Weekly refresh: pages read through Firecrawl are re-rendered only when our copy is older than this. */
  "crawl.renderRecheckDays": 28,
  /** Weekly refresh: skip a site whose last refresh ended less than this many days ago. */
  "crawl.refreshMinDays": 6,
  // M05 Document Ingestion
  "docs.maxBytes": 50 * 1024 * 1024,
  /** Comma-separated: pdf, docx, pptx, xlsx, csv, txt, md. */
  "docs.allowedTypes": "pdf,docx,pptx,xlsx,csv,txt,md",
  /** Median text characters per PDF page below which it's treated as scanned (→ Claude transcription). */
  "docs.scannedCharsPerPageThreshold": 100,
  /** Pages per Claude transcription call (keeps each call inside the output cap and action time limit). */
  "docs.pdfPartPages": 30,
  /** Rows kept verbatim per spreadsheet table; the rest are summarised. */
  "docs.sheetMaxRows": 200,
  // M06 Business Brain
  /** OpenRouter embedding model for chunks, queries and the inventory. Must output 1024 dimensions. */
  "brain.embeddingModel": "mongodb/voyage-4-large",
  /** OpenRouter rerank model for retrieval. */
  "brain.rerankModel": "mongodb/rerank-3",
  "brain.chunkMinTokens": 300,
  "brain.chunkMaxTokens": 800,
  /** Evidence items returned per retrieval. */
  "brain.retrieveK": 8,
  /** Candidates taken from each of vector and full-text search, before fusion and rerank. */
  "brain.retrieveCandidates": 40,
  /** Rerank relevance below this is dropped. */
  "brain.rerankThreshold": 0.3,
  /** Budget of the business's strongest original copy sent to profile synthesis. */
  "brain.profileRawCopyTokens": 30000,
  /** Documents longer than this get their outline, not their full text, as chunk-context input. */
  "brain.contextDocMaxTokens": 40000,
  /** Chunks contextualised per Haiku call (the document is cached across calls). */
  "brain.contextBatchSize": 20,
  /** Chunk text per fact-extraction call. */
  "brain.factBatchTokens": 12000,
  /** Text from the start of a source sent to the summary call. */
  "brain.summaryInputTokens": 12000,
  /** Most blog posts kept in the content inventory (older title-only posts included). */
  "brain.inventoryMaxPosts": 2000,
  /** Blog posts summarised per Haiku call when building the inventory. */
  "brain.inventoryBatchSize": 40,
  /** Most sourceIds / chunkIds kept on one fact. */
  "brain.factMaxRefs": 20,
  /** Re-synthesise the profile when this share of sources changed at a refresh… */
  "brain.resynthChangedShare": 0.2,
  /** …or when the last synthesis is this many days old. */
  "brain.resynthMaxAgeDays": 90,
  // M08 Topic Planning
  "planning.horizonWeeks": 3,
  "planning.leadDays": 7,
} as const;

export type SettingKey = keyof typeof SETTINGS_DEFAULTS;

type Widen<T> = T extends number ? number : T extends string ? string : T extends boolean ? boolean : T;
export type SettingValue<K extends SettingKey> = Widen<(typeof SETTINGS_DEFAULTS)[K]>;

export type SettingScope = {
  siteId?: string;
  orgId?: Id<"organizations">;
  plan?: string;
};

export function isSettingKey(key: string): key is SettingKey {
  return Object.prototype.hasOwnProperty.call(SETTINGS_DEFAULTS, key);
}

/** Validate a value against the default's type. Returns an error message or null. */
export function validateSettingValue(key: SettingKey, value: unknown): string | null {
  const expected = typeof SETTINGS_DEFAULTS[key];
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (expected !== actual) return `Setting ${key} expects a ${expected}, got ${actual}`;
  if (typeof value === "number" && !Number.isFinite(value)) return `Setting ${key} must be a finite number`;
  if (expected === "object") {
    // Object settings are maps of name → finite number (e.g. ops.stageMinutes).
    const bad = Object.entries(value as Record<string, unknown>).find(([, n]) => typeof n !== "number" || !Number.isFinite(n));
    if (bad) return `Setting ${key}: "${bad[0]}" must be a finite number`;
  }
  return null;
}

export async function getSetting<K extends SettingKey>(
  ctx: QueryCtx,
  key: K,
  scope: SettingScope = {},
): Promise<SettingValue<K>> {
  const candidates: Array<{ scope: "site" | "org" | "plan" | "global"; scopeId?: string }> = [];
  if (scope.siteId) candidates.push({ scope: "site", scopeId: scope.siteId });
  if (scope.orgId) candidates.push({ scope: "org", scopeId: scope.orgId });
  if (scope.plan) candidates.push({ scope: "plan", scopeId: scope.plan });
  candidates.push({ scope: "global" });

  for (const c of candidates) {
    const row = await ctx.db
      .query("settings")
      .withIndex("by_scope_key", (q) => q.eq("scope", c.scope).eq("scopeId", c.scopeId).eq("key", key))
      .unique();
    if (row) return row.value as SettingValue<K>;
  }
  return SETTINGS_DEFAULTS[key] as SettingValue<K>;
}
