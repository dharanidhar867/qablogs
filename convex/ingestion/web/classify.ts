/**
 * M04.4 URL classification (rules) and M04.5 selection plan. Pure.
 */

export const PAGE_TYPES = [
  "home",
  "about",
  "service",
  "product",
  "category",
  "location",
  "blog_post",
  "blog_index",
  "case_study",
  "testimonial",
  "pricing",
  "faq",
  "contact",
  "team",
  "legal",
  "tag_archive",
  "pagination",
  "utility",
  "other",
] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/** Never fetched: listing/utility pages with no business facts. */
export const EXCLUDED_TYPES = new Set<string>(["tag_archive", "pagination", "utility", "legal", "blog_index"]);

/** Types whose pages must carry real text; thin extraction there means "try rendering". */
export const CONTENT_TYPES = new Set<string>(["home", "about", "service", "product", "category", "location", "blog_post", "case_study", "pricing", "faq", "team", "other"]);

// Locale prefixes like /en/, /en-us/, /fr-ca/ are stripped before matching.
const LOCALE_PREFIX = /^\/[a-z]{2}(?:[-_][a-z]{2})?(?=\/|$)/i;

type Rule = [RegExp, PageType];

/** Ordered: first match wins. Patterns run on the lower-cased path without locale prefix. */
const RULES: Rule[] = [
  [/^\/?$/, "home"],
  [/^\/(index|home)(\.html?|\.php)?$/, "home"],
  [/(^|\/)page\/\d+\/?$/, "pagination"],
  [/(^|\/)(tag|tags|author|authors|archive|archives)(\/|$)/, "tag_archive"],
  [/^\/category\//, "tag_archive"], // WordPress blog categories (shop categories are product-category / collections)
  [/^\/\d{4}(\/\d{2}(\/\d{2})?)?\/?$/, "tag_archive"], // date archives
  [/(^|\/)(cart|basket|checkout|my-account|account|login|log-in|signin|sign-in|signup|sign-up|register|wishlist|search|feed|rss|wp-admin|wp-login\.php|cdn-cgi|compare)(\/|$|\.)/, "utility"],
  [/(^|\/)(privacy|privacy-policy|terms|terms-of-service|terms-and-conditions|tos|cookies?|cookie-policy|legal|disclaimer|gdpr|refund-policy|return-policy|returns-policy|shipping-policy|accessibility|imprint|impressum)(\/|$|\.)/, "legal"],
  [/(^|\/)(about|about-us|our-story|who-we-are|company|why-us)(\/|$|\.)/, "about"],
  [/(^|\/)(team|our-team|people|staff|leadership|meet-the-team)(\/|$|\.)/, "team"],
  [/(^|\/)(pricing|plans|prices|rates|packages)(\/|$|\.)/, "pricing"],
  [/(^|\/)(faq|faqs|frequently-asked-questions|help-center)(\/|$|\.)/, "faq"],
  [/(^|\/)(contact|contact-us|get-in-touch|enquire|enquiry|book|book-now|appointments?)(\/|$|\.)/, "contact"],
  [/(^|\/)(case-studies|case-study|portfolio|projects|our-work|work|success-stories)(\/|$)/, "case_study"],
  [/(^|\/)(testimonials?|reviews)(\/|$|\.)/, "testimonial"],
  [/(^|\/)(locations?|areas-we-serve|areas-served|service-areas?|branches|stores|find-us)(\/|$)/, "location"],
  [/^\/(products?)\/[^/]+/, "product"],
  [/^\/(collections|product-category|product-categories|shop)(\/|$)/, "category"],
  [/^\/(services?|what-we-do|solutions|treatments|practice-areas)(\/|$)/, "service"],
  [/^\/(blog|news|articles|insights|journal|stories|resources|posts|updates)\/?$/, "blog_index"],
  [/^\/(blog|news|articles|insights|journal|stories|resources|posts|updates)\/.+/, "blog_post"],
  [/^\/\d{4}\/\d{2}(\/\d{2})?\/[^/]+/, "blog_post"], // WordPress date permalinks
  [/^\/blogs\/[^/]+\/[^/]+/, "blog_post"], // Shopify /blogs/news/slug
  [/^\/blogs\/[^/]+\/?$/, "blog_index"],
];

/** Page type from URL rules, or null when no rule matches (→ LLM classifier). */
export function classifyByRules(url: string): PageType | null {
  let path: string;
  try {
    const u = new URL(url);
    path = decodeURIComponent(u.pathname).toLowerCase();
    if (/[?&](page|paged|p)=\d+/.test(u.search)) return "pagination";
    if (/[?&](s|q|search)=/.test(u.search)) return "utility";
  } catch {
    return null;
  }
  const stripped = path.replace(LOCALE_PREFIX, "") || "/";
  const candidate = stripped.length > 1 ? stripped.replace(/\/+$/, "") : stripped;
  for (const [re, type] of RULES) if (re.test(candidate)) return type;
  return null;
}

// ---------------------------------------------------------------- selection (M04.5)

export type SelectionInput = {
  id: string;
  url: string;
  pageType: string;
  /** Already fetched in an earlier run: counts toward the budget, not re-fetched. */
  alreadyFetched: boolean;
  robotsAllowed: boolean;
  publishedAt?: number;
  lastmod?: number;
  depth: number;
};

export type SelectionDecision = { id: string; selected: boolean; reason?: "budget" | "excluded_type" | "robots" | "inventory_only" };

/**
 * Priority order (spec): 1 home/about/pricing/faq/team/contact · 2 service, category, location ·
 * 3 case studies, testimonials · 4 newest `blogPostsWithBody` blog posts (the rest are kept
 * title-only for the inventory) · 5 products, sampled evenly · 6 anything else, shallowest first.
 */
export function planSelection(items: SelectionInput[], budget: number, blogPostsWithBody: number): SelectionDecision[] {
  const decisions = new Map<string, SelectionDecision>();
  let remaining = Math.max(0, budget);
  const take = (list: SelectionInput[]) => {
    for (const item of list) {
      if (decisions.has(item.id)) continue;
      if (remaining > 0) {
        decisions.set(item.id, { id: item.id, selected: true });
        remaining--;
      } else {
        decisions.set(item.id, { id: item.id, selected: false, reason: "budget" });
      }
    }
  };

  const candidates: SelectionInput[] = [];
  for (const item of items) {
    if (!item.robotsAllowed) decisions.set(item.id, { id: item.id, selected: false, reason: "robots" });
    else if (EXCLUDED_TYPES.has(item.pageType)) decisions.set(item.id, { id: item.id, selected: false, reason: "excluded_type" });
    else candidates.push(item);
  }
  const byType = (...types: string[]) =>
    candidates.filter((c) => types.includes(c.pageType)).sort((a, b) => a.depth - b.depth || a.url.localeCompare(b.url));

  // Previously fetched pages stay selected first (a retry doesn't throw away work).
  take(candidates.filter((c) => c.alreadyFetched));
  take(byType("home", "about", "pricing", "faq", "team", "contact"));
  take(byType("service", "category", "location"));
  take(byType("case_study", "testimonial"));

  const date = (c: SelectionInput) => c.publishedAt ?? c.lastmod ?? 0;
  const posts = candidates.filter((c) => c.pageType === "blog_post" && !decisions.has(c.id)).sort((a, b) => date(b) - date(a));
  take(posts.slice(0, blogPostsWithBody));
  for (const p of posts.slice(blogPostsWithBody)) {
    if (!decisions.has(p.id)) decisions.set(p.id, { id: p.id, selected: false, reason: "inventory_only" });
  }

  const products = byType("product").filter((c) => !decisions.has(c.id));
  if (products.length > remaining && remaining > 0) {
    const step = products.length / remaining;
    const sampled = Array.from({ length: remaining }, (_, i) => products[Math.floor(i * step)]);
    take(sampled);
  }
  take(products);
  take(candidates.filter((c) => !decisions.has(c.id)).sort((a, b) => a.depth - b.depth || a.url.localeCompare(b.url)));

  return items.map((i) => decisions.get(i.id)!);
}

// ---------------------------------------------------------------- quality (M04.6)

export type QualityInput = {
  status: number;
  headers: Record<string, string>;
  htmlLength: number;
  title?: string;
  textChars: number;
  readabilityOk: boolean;
  emptySpa: boolean;
  pageType: string;
};

export type Quality = { textChars: number; textHtmlRatio: number; reasons: string[] };

/** Tier-1 extraction quality test (spec): any reason means "escalate to rendering". */
export function assessQuality(q: QualityInput): Quality {
  const reasons: string[] = [];
  const textHtmlRatio = q.htmlLength > 0 ? q.textChars / q.htmlLength : 0;
  const challenge = /just a moment|attention required|access denied|checking your browser|ddos-guard|are you a robot|captcha/i.test(q.title ?? "");
  if ([403, 429, 503].includes(q.status) && (q.headers["cf-ray"] || q.headers["cf-mitigated"] || challenge)) reasons.push("bot_challenge");
  else if (q.status >= 400) reasons.push(`http_${q.status}`);
  if (challenge && !reasons.includes("bot_challenge")) reasons.push("bot_challenge");
  if (q.emptySpa) reasons.push("js_required");
  if (!q.readabilityOk) reasons.push("no_main_content");
  if (CONTENT_TYPES.has(q.pageType) && q.textChars < 200) reasons.push("thin_text");
  if (q.htmlLength > 0 && textHtmlRatio < 0.02 && q.textChars < 2_000) reasons.push("low_text_ratio");
  return { textChars: q.textChars, textHtmlRatio: Math.round(textHtmlRatio * 1000) / 1000, reasons };
}

/** Reasons that rendering can fix. A 404 or 410 can't be rescued by Firecrawl. */
export function shouldEscalate(q: Quality, status: number): boolean {
  if (status === 404 || status === 410) return false;
  return q.reasons.length > 0;
}
