import { appError } from "../../../lib/errors";

/**
 * M04.7 Firecrawl v2 client (docs.firecrawl.dev, read Dec 2026). Plain fetch; no SDK.
 * Callers take a `firecrawlGlobal` token and run inside `firecrawlPool` (M02).
 *
 * - scrape: POST /v2/scrape → { success, data: { markdown, links[], html?, metadata { title,
 *   description, language, sourceURL, url, statusCode, error } } }
 * - map:    POST /v2/map    → { success, links: [{ url, title?, description? }] }
 * - errors: { success: false, error, code? }; 408/429/5xx retryable (429 may send Retry-After s)
 */

export const FIRECRAWL_BASE_URL = "https://api.firecrawl.dev/v2";

export function firecrawlConfigured(): boolean {
  return Boolean(process.env.FIRECRAWL_API_KEY);
}

export type FirecrawlScrape = {
  markdown: string;
  links: string[];
  html?: string;
  title?: string;
  description?: string;
  language?: string;
  finalUrl: string;
  statusCode: number;
  error?: string;
};

const first = (v: unknown): string | undefined => (Array.isArray(v) ? (typeof v[0] === "string" ? v[0] : undefined) : typeof v === "string" ? v : undefined);

async function call(path: string, body: unknown, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  const key = process.env.FIRECRAWL_API_KEY;
  if (!key) throw appError("CONFIG_MISSING", "FIRECRAWL_API_KEY is not set on this deployment");
  let res: Response;
  try {
    res = await fetchImpl(`${FIRECRAWL_BASE_URL}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs + 15_000),
    });
  } catch (e) {
    throw appError("VENDOR_ERROR", `Firecrawl request failed: ${String(e)}`, true);
  }
  const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; code?: string };
  if (res.ok && json.success !== false) return json;
  const msg = `Firecrawl ${res.status}${json.code ? ` ${json.code}` : ""}: ${json.error ?? res.statusText}`;
  if (res.status === 429) {
    const ra = Number(res.headers.get("retry-after"));
    throw appError("VENDOR_RATE_LIMIT", msg, true, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 10_000);
  }
  if (res.status === 401) throw appError("VENDOR_AUTH", msg);
  if (res.status === 402) throw appError("INSUFFICIENT_CREDITS", msg);
  if ([408, 500, 502, 503, 504].includes(res.status)) throw appError("VENDOR_ERROR", msg, true);
  throw appError("VENDOR_ERROR", msg);
}

export async function firecrawlScrape(
  url: string,
  opts: { waitForMs?: number; enhancedProxy?: boolean; maxAgeMs?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<FirecrawlScrape> {
  const timeout = opts.timeoutMs ?? 60_000;
  const json = (await call(
    "/scrape",
    {
      url,
      formats: [{ type: "markdown" }, { type: "links" }],
      onlyMainContent: true,
      waitFor: opts.waitForMs ?? 0,
      timeout,
      proxy: opts.enhancedProxy ? "enhanced" : "auto",
      // Ingestion wants fresh pages; refresh runs compare hashes against what we stored.
      maxAge: opts.maxAgeMs ?? 0,
      blockAds: true,
    },
    timeout,
    opts.fetchImpl ?? fetch,
  )) as { data?: { markdown?: string; links?: unknown[]; html?: string; metadata?: Record<string, unknown> } };
  const data = json.data ?? {};
  const m = data.metadata ?? {};
  return {
    markdown: data.markdown ?? "",
    links: (data.links ?? []).filter((l): l is string => typeof l === "string"),
    html: data.html,
    title: first(m.title),
    description: first(m.description),
    language: first(m.language),
    finalUrl: first(m.url) ?? first(m.sourceURL) ?? url,
    statusCode: typeof m.statusCode === "number" ? m.statusCode : 200,
    error: typeof m.error === "string" ? m.error : undefined,
  };
}

export async function firecrawlMap(
  url: string,
  opts: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<Array<{ url: string; title?: string }>> {
  const json = (await call(
    "/map",
    { url, limit: opts.limit ?? 5000, includeSubdomains: false, sitemap: "include", ignoreQueryParameters: true, timeout: 60_000 },
    60_000,
    opts.fetchImpl ?? fetch,
  )) as { links?: Array<{ url?: string; title?: string } | string> };
  return (json.links ?? [])
    .map((l) => (typeof l === "string" ? { url: l } : { url: l.url ?? "", title: l.title }))
    .filter((l) => l.url);
}
