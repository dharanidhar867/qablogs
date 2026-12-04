"use node";

import { v } from "convex/values";
import { internalAction } from "../../_generated/server";
import { isAppError } from "../../lib/errors";
import { detectPlatform, looksLikeEmptySpa } from "./parsers";
import { makeCrawler } from "./polite";
import { fetchTier1 } from "./router";

/**
 * Operator tool: run tier 1 (polite fetch + extraction + quality test) on one URL and report
 * what we got, without saving anything.
 *   npx convex run ingestion/web/diagnose:page '{"url":"https://example.com/about"}'
 */
export const page = internalAction({
  args: { url: v.string(), pageType: v.optional(v.string()) },
  handler: async (ctx, { url, pageType }) => {
    const u = new URL(url);
    const crawler = makeCrawler(u.hostname.replace(/^www\./, ""), u.origin, null, 1);
    try {
      const r = await fetchTier1(ctx, crawler, url, pageType ?? "other");
      return {
        status: r.status,
        finalUrl: r.finalUrl,
        platform: r.html ? detectPlatform(r.html, r.headers ?? {}, false) : null,
        emptySpa: r.html ? looksLikeEmptySpa(r.html) : null,
        title: r.title ?? null,
        h1: r.extracted?.h1 ?? null,
        language: r.extracted?.language ?? null,
        headings: r.extracted?.headings.slice(0, 10) ?? [],
        wordCount: r.extracted?.wordCount ?? 0,
        quality: r.quality,
        wouldEscalate: r.escalate,
        links: r.links.length,
        markdownPreview: r.markdown.slice(0, 600),
      };
    } catch (e) {
      return { error: isAppError(e) ? `${e.data.code}: ${e.data.message}` : String(e) };
    }
  },
});
