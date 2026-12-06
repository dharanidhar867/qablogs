import { appError } from "../../lib/errors";

/**
 * M07.2 DataForSEO v3 client (docs.dataforseo.com, read Dec 2026). Plain fetch, Basic auth from
 * DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD (the API login and API password from app.dataforseo.com/
 * api-access, not the account password). Callers run inside `seoPool` (M02).
 *
 * Every Live endpoint takes one task: POST [ {task} ] → { status_code, cost, tasks: [ { status_code,
 * status_message, cost, result: [...] } ] }. HTTP is 200 except 401/402/404/500; real errors are in
 * the task's `status_code` (20000 = ok). Each function returns its normalised rows plus `costUsd`,
 * the response's `cost`, so the caller can record spend on the run.
 *
 * Rate limits worth knowing: 30 simultaneous requests per account (seoPool stays under it), and
 * Google Ads endpoints (search_volume) at most 12 requests per minute.
 */

export const DATAFORSEO_BASE_URL = "https://api.dataforseo.com/v3";
export const DATAFORSEO_SANDBOX_URL = "https://sandbox.dataforseo.com/v3";

/**
 * DATAFORSEO_SANDBOX=true sends every call to DataForSEO's free Sandbox: same request and response
 * format, dummy data, no charge. For development deployments; never set it in production.
 */
export function dataforseoSandbox(): boolean {
  return process.env.DATAFORSEO_SANDBOX === "true";
}

export function dataforseoConfigured(): boolean {
  return Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);
}

/** Keyword key as DataForSEO stores it: lowercase, single spaces. */
export function normaliseKeyword(keyword: string): string {
  return keyword.trim().toLowerCase().replace(/\s+/g, " ");
}

export type KeywordMetrics = {
  keyword: string;
  volume?: number;
  cpc?: number;
  /** Keyword difficulty 0–100. */
  kd?: number;
  /** informational | navigational | commercial | transactional */
  intent?: string;
  /** Monthly search volumes, oldest first. */
  trend?: number[];
};

export type SerpResult = {
  organic: Array<{ rank: number; url: string; domain: string; title: string }>;
  paa: string[];
  features: string[];
};

export type RankedKeyword = KeywordMetrics & { position: number; url: string };

type Opts = { fetchImpl?: typeof fetch; timeoutMs?: number };
type Located = { locationCode: number; language: string };

/** Task status codes that mean "try again later". */
const RETRYABLE_TASK_CODES = new Set([40101, 40103, 40107, 40209, 50000, 50001, 50301, 50303, 50401]);

type TaskResponse = { result: Array<Record<string, unknown>>; costUsd: number };

/** POST one task to a Live endpoint and return its result array and cost. */
export async function dfsPost(path: string, task: Record<string, unknown>, opts: Opts = {}): Promise<TaskResponse> {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) throw appError("CONFIG_MISSING", "DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are not set on this deployment");
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${dataforseoSandbox() ? DATAFORSEO_SANDBOX_URL : DATAFORSEO_BASE_URL}${path}`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${login}:${password}`)}`, "content-type": "application/json" },
      body: JSON.stringify([task]),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 130_000),
    });
  } catch (e) {
    throw appError("VENDOR_ERROR", `DataForSEO request failed: ${String(e)}`, true);
  }
  const json = (await res.json().catch(() => ({}))) as {
    status_code?: number;
    status_message?: string;
    cost?: number;
    tasks?: Array<{ status_code?: number; status_message?: string; cost?: number; result?: unknown[] | null }>;
  };
  const top = `DataForSEO ${path}`;
  if (res.status === 401) throw appError("VENDOR_AUTH", `${top}: unauthorized (check DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD)`);
  if (res.status === 402) throw appError("INSUFFICIENT_CREDITS", `${top}: payment required (top up the DataForSEO balance)`);
  if (res.status >= 500) throw appError("VENDOR_ERROR", `${top}: HTTP ${res.status}`, true);
  if (!res.ok) throw appError("VENDOR_ERROR", `${top}: HTTP ${res.status} ${json.status_message ?? res.statusText}`);

  const t = json.tasks?.[0];
  const code = t?.status_code ?? json.status_code ?? 0;
  const message = t?.status_message ?? json.status_message ?? "no task in response";
  const costUsd = t?.cost ?? json.cost ?? 0;
  // 40102 "no search results": a normal empty answer. 40106: partial results, charged only for what came back.
  if (code === 20000 || code === 40102 || code === 40106) {
    return { result: ((t?.result ?? []) as Array<Record<string, unknown> | null>).filter((r): r is Record<string, unknown> => Boolean(r)), costUsd };
  }
  const msg = `${top}: ${code} ${message}`;
  if (code === 40100 || code === 40104 || code === 40201 || code === 40207) throw appError("VENDOR_AUTH", msg);
  if (code === 40200 || code === 40210) throw appError("INSUFFICIENT_CREDITS", msg);
  if (code === 40202) throw appError("VENDOR_RATE_LIMIT", msg, true, 60_000);
  if (code === 40209) throw appError("VENDOR_RATE_LIMIT", msg, true, 5_000);
  if (RETRYABLE_TASK_CODES.has(code)) throw appError("VENDOR_ERROR", msg, true);
  throw appError("VENDOR_ERROR", msg);
}

// ── Normalisers ──────────────────────────────────────────────────────────────────────────

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Monthly searches arrive newest first; stored oldest first. */
function trendOf(monthly: unknown): number[] | undefined {
  const rows = arr(monthly)
    .map(obj)
    .map((m) => ({ y: num(m.year) ?? 0, m: num(m.month) ?? 0, v: num(m.search_volume) }))
    .filter((m) => m.v !== undefined)
    .sort((a, b) => a.y - b.y || a.m - b.m);
  return rows.length ? rows.map((m) => m.v!) : undefined;
}

/** A DataForSEO Labs keyword object (keyword_ideas item, related_keywords keyword_data, …). */
export function labsKeyword(raw: unknown): KeywordMetrics | null {
  const k = obj(raw);
  const keyword = str(k.keyword);
  if (!keyword) return null;
  const info = obj(k.keyword_info);
  return {
    keyword: normaliseKeyword(keyword),
    volume: num(info.search_volume),
    cpc: num(info.cpc),
    kd: num(obj(k.keyword_properties).keyword_difficulty),
    intent: str(obj(k.search_intent_info).main_intent),
    trend: trendOf(info.monthly_searches),
  };
}

const itemsOf = (result: Array<Record<string, unknown>>) => result.flatMap((r) => arr(r.items));

function dedupe(rows: Array<KeywordMetrics | null>): KeywordMetrics[] {
  const seen = new Map<string, KeywordMetrics>();
  for (const r of rows) if (r && !seen.has(r.keyword)) seen.set(r.keyword, r);
  return [...seen.values()];
}

// ── Endpoints ────────────────────────────────────────────────────────────────────────────

/** Labs keyword_ideas: same-category ideas for up to 200 seeds. */
export async function keywordIdeas(seeds: string[], where: Located & { limit?: number }, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/dataforseo_labs/google/keyword_ideas/live",
    { keywords: seeds.slice(0, 200), location_code: where.locationCode, language_code: where.language, limit: where.limit ?? 700 },
    opts,
  );
  return { keywords: dedupe(itemsOf(result).map(labsKeyword)), costUsd };
}

/** Labs keyword_suggestions: long-tail queries containing the seed. */
export async function keywordSuggestions(seed: string, where: Located & { limit?: number }, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/dataforseo_labs/google/keyword_suggestions/live",
    { keyword: seed, location_code: where.locationCode, language_code: where.language, limit: where.limit ?? 500 },
    opts,
  );
  return { keywords: dedupe(itemsOf(result).map(labsKeyword)), costUsd };
}

/** Labs related_keywords: Google's "searches related to", `depth` 0–4 (1 ≈ 8, 2 ≈ 72 keywords). */
export async function relatedKeywords(seed: string, where: Located & { depth?: number; limit?: number }, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/dataforseo_labs/google/related_keywords/live",
    { keyword: seed, location_code: where.locationCode, language_code: where.language, depth: where.depth ?? 2, limit: where.limit ?? 500 },
    opts,
  );
  return { keywords: dedupe(itemsOf(result).map((i) => labsKeyword(obj(i).keyword_data))), costUsd };
}

/** Labs bulk_keyword_difficulty: KD for up to 1000 keywords. */
export async function bulkKeywordDifficulty(keywords: string[], where: Located, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/dataforseo_labs/google/bulk_keyword_difficulty/live",
    { keywords: keywords.slice(0, 1000), location_code: where.locationCode, language_code: where.language },
    opts,
  );
  const rows = itemsOf(result)
    .map(obj)
    .map((i) => ({ keyword: normaliseKeyword(str(i.keyword) ?? ""), kd: num(i.keyword_difficulty) }))
    .filter((r) => r.keyword);
  return { rows, costUsd };
}

/** Labs search_intent: main intent for up to 1000 keywords (not location-specific). */
export async function searchIntent(keywords: string[], opts: Opts = {}) {
  const { result, costUsd } = await dfsPost("/dataforseo_labs/google/search_intent/live", { keywords: keywords.slice(0, 1000) }, opts);
  const rows = itemsOf(result)
    .map(obj)
    .map((i) => ({ keyword: normaliseKeyword(str(i.keyword) ?? ""), intent: str(obj(i.keyword_intent).label) }))
    .filter((r) => r.keyword);
  return { rows, costUsd };
}

/** Google Ads search_volume: exact volume, CPC and 12-month trend for up to 1000 keywords (one charge per call). */
export async function searchVolume(keywords: string[], where: Located, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/keywords_data/google_ads/search_volume/live",
    { keywords: keywords.slice(0, 1000), location_code: where.locationCode, language_code: where.language },
    opts,
  );
  const rows = result
    .map((r) => ({
      keyword: normaliseKeyword(str(r.keyword) ?? ""),
      volume: num(r.search_volume),
      cpc: num(r.cpc),
      trend: trendOf(r.monthly_searches),
    }))
    .filter((r) => r.keyword);
  return { rows, costUsd };
}

/** Labs ranked_keywords: what a domain ranks for (positions ≤ `maxPosition`), with each keyword's metrics. */
export async function rankedKeywords(target: string, where: Located & { maxPosition?: number; limit?: number }, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/dataforseo_labs/google/ranked_keywords/live",
    {
      target,
      location_code: where.locationCode,
      language_code: where.language,
      item_types: ["organic"],
      filters: [["ranked_serp_element.serp_item.rank_group", "<=", where.maxPosition ?? 20]],
      order_by: ["keyword_data.keyword_info.search_volume,desc"],
      limit: where.limit ?? 1000,
    },
    opts,
  );
  const keywords: RankedKeyword[] = [];
  for (const raw of itemsOf(result)) {
    const i = obj(raw);
    const k = labsKeyword(i.keyword_data);
    const serp = obj(obj(i.ranked_serp_element).serp_item);
    const position = num(serp.rank_group);
    if (k && position !== undefined) keywords.push({ ...k, position, url: str(serp.url) ?? "" });
  }
  return { keywords, costUsd };
}

/**
 * SERP organic live/advanced: Google's top results, People Also Ask and SERP features.
 * `resolve_goto_urls` (default false) turns Google's google.com/goto redirect links back into the
 * real URLs, which clustering compares; `resolve_poisoned_results` restores scrambled results at the
 * price of one more SERP page ($0.002 → $0.004 at Dec 2026 prices). Results still on google.com are dropped.
 */
export async function serpOrganic(keyword: string, where: Located & { depth?: number }, opts: Opts = {}) {
  const { result, costUsd } = await dfsPost(
    "/serp/google/organic/live/advanced",
    { keyword, location_code: where.locationCode, language_code: where.language, depth: where.depth ?? 10, device: "desktop", resolve_goto_urls: true, resolve_poisoned_results: true },
    { timeoutMs: 280_000, ...opts },
  );
  const r = result[0] ?? {};
  const items = arr(r.items).map(obj);
  const organic = items
    .filter((i) => i.type === "organic")
    .map((i) => ({ rank: num(i.rank_group) ?? 0, url: str(i.url) ?? "", domain: (str(i.domain) ?? "").replace(/^www\./, ""), title: str(i.title) ?? "" }))
    .filter((o) => o.url && !/(^|\.)google\.[a-z.]+$/.test(o.domain))
    .slice(0, where.depth ?? 10);
  const paa = items
    .filter((i) => i.type === "people_also_ask")
    .flatMap((i) => arr(i.items).map((q) => str(obj(q).title)))
    .filter((q): q is string => Boolean(q));
  const features = [...new Set(arr(r.item_types).filter((t): t is string => typeof t === "string" && t !== "organic"))];
  const serp: SerpResult = { organic, paa, features };
  return { serp, costUsd };
}
