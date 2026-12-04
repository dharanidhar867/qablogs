"use node";

import { Readability } from "@mozilla/readability";
import { createHash } from "node:crypto";
import { franc } from "franc-min";
import { parseHTML } from "linkedom";
import { htmlToMarkdown } from "./markdown";

/**
 * M04.6 page extraction: HTML → main content Markdown + metadata (architecture §4.7).
 * linkedom (DOM) + @mozilla/readability (main content: drops nav, footer, cookie banners) →
 * turndown (Markdown; tables kept). Relative links/images are made absolute first.
 */

export type Extracted = {
  title?: string;
  metaDescription?: string;
  canonicalUrl?: string;
  h1?: string;
  headings: string[];
  language?: string;
  publishedAt?: number;
  markdown: string;
  /** Main-content plain text length (quality test). */
  textChars: number;
  wordCount: number;
  readabilityOk: boolean;
  /** Every <a href> on the page, absolute (caller filters to the site). */
  links: string[];
  contentHash: string;
};

const ISO3_TO_1: Record<string, string> = {
  eng: "en", spa: "es", fra: "fr", deu: "de", ita: "it", por: "pt", nld: "nl", swe: "sv", dan: "da", nob: "no", nno: "no",
  fin: "fi", pol: "pl", tur: "tr", arb: "ar", heb: "he", hin: "hi", ind: "id", zlm: "ms", tha: "th", jpn: "ja", kor: "ko",
};

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export function detectLanguage(text: string, htmlLang?: string): string | undefined {
  const sample = text.slice(0, 4_000);
  if (sample.length >= 200) {
    const iso1 = ISO3_TO_1[franc(sample)];
    if (iso1) return iso1;
  }
  const lang = htmlLang?.trim().toLowerCase().split(/[-_]/)[0];
  return lang && /^[a-z]{2}$/.test(lang) ? lang : undefined;
}

/** sha256 of the normalised main text: the change-detection key. */
export function contentHashOf(text: string): string {
  return createHash("sha256").update(clean(text).toLowerCase()).digest("hex");
}

function absolutise(document: Document, baseUrl: string) {
  for (const [selector, attr] of [
    ["a[href]", "href"],
    ["img[src]", "src"],
  ] as const) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      const value = el.getAttribute(attr);
      if (!value || /^(data|mailto|tel|javascript):/i.test(value) || value.startsWith("#")) continue;
      try {
        el.setAttribute(attr, new URL(value, baseUrl).toString());
      } catch {
        el.removeAttribute(attr);
      }
    }
  }
}

function parseDateAttr(s: string | null | undefined): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

export function extractPage(html: string, baseUrl: string): Extracted {
  const { document } = parseHTML(html);
  absolutise(document as unknown as Document, baseUrl);
  const doc = document as unknown as Document;
  const meta = (name: string) =>
    doc.querySelector(`meta[name="${name}"]`)?.getAttribute("content") ?? doc.querySelector(`meta[property="${name}"]`)?.getAttribute("content") ?? undefined;

  const title = clean(doc.querySelector("title")?.textContent) || clean(meta("og:title")) || undefined;
  const metaDescription = clean(meta("description") ?? meta("og:description")) || undefined;
  const canonicalHref = doc.querySelector('link[rel="canonical"]')?.getAttribute("href");
  let canonicalUrl: string | undefined;
  try {
    canonicalUrl = canonicalHref ? new URL(canonicalHref, baseUrl).toString() : undefined;
  } catch {
    canonicalUrl = undefined;
  }
  const h1 = clean(doc.querySelector("h1")?.textContent) || undefined;
  const headings = Array.from(doc.querySelectorAll("h2, h3"))
    .map((h) => `${h.tagName.toLowerCase() === "h2" ? "##" : "###"} ${clean(h.textContent)}`)
    .filter((h) => h.length > 4)
    .slice(0, 60);
  const links = Array.from(doc.querySelectorAll("a[href]"))
    .map((a) => a.getAttribute("href") ?? "")
    .filter((h) => /^https?:/i.test(h));
  const htmlLang = doc.documentElement?.getAttribute("lang") ?? undefined;
  const publishedMeta = parseDateAttr(meta("article:published_time")) ?? parseDateAttr(doc.querySelector("time[datetime]")?.getAttribute("datetime"));

  // Readability mutates its document: give it its own copy.
  const { document: forReadability } = parseHTML(html);
  absolutise(forReadability as unknown as Document, baseUrl);
  let article: ReturnType<Readability["parse"]> = null;
  try {
    article = new Readability(forReadability as unknown as Document, { charThreshold: 100 }).parse();
  } catch {
    article = null;
  }

  let markdown: string;
  let text: string;
  if (article?.content) {
    markdown = htmlToMarkdown(article.content);
    text = clean(article.textContent);
  } else {
    const body = doc.querySelector("body");
    for (const el of Array.from(body?.querySelectorAll("script, style, noscript, nav, footer, header, form, svg") ?? [])) el.remove();
    markdown = body ? htmlToMarkdown(body.innerHTML) : "";
    text = clean(body?.textContent);
  }

  return {
    title,
    metaDescription,
    canonicalUrl,
    h1,
    headings,
    language: detectLanguage(text, htmlLang),
    publishedAt: parseDateAttr(article?.publishedTime) ?? publishedMeta,
    markdown,
    textChars: text.length,
    wordCount: text ? text.split(/\s+/).length : 0,
    readabilityOk: Boolean(article?.content) && clean(article?.textContent).length > 0,
    links: [...new Set(links)].slice(0, 1_000),
    contentHash: contentHashOf(text),
  };
}

/** Markdown from an HTML fragment that is already main content (WordPress REST `content.rendered`). */
export function extractFragment(html: string, baseUrl: string): Pick<Extracted, "markdown" | "textChars" | "wordCount" | "headings" | "links" | "contentHash"> & { language?: string } {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  absolutise(document as unknown as Document, baseUrl);
  const doc = document as unknown as Document;
  const body = doc.querySelector("body");
  const text = clean(body?.textContent);
  return {
    markdown: body ? htmlToMarkdown(body.innerHTML) : "",
    textChars: text.length,
    wordCount: text ? text.split(/\s+/).length : 0,
    headings: Array.from(doc.querySelectorAll("h2, h3"))
      .map((h) => `${h.tagName.toLowerCase() === "h2" ? "##" : "###"} ${clean(h.textContent)}`)
      .filter((h) => h.length > 4)
      .slice(0, 60),
    links: Array.from(doc.querySelectorAll("a[href]"))
      .map((a) => a.getAttribute("href") ?? "")
      .filter((h) => /^https?:/i.test(h)),
    contentHash: contentHashOf(text),
    language: detectLanguage(text),
  };
}

/** Decode HTML entities in a short string (WordPress `title.rendered`). */
export function decodeEntities(s: string): string {
  const { document } = parseHTML(`<!doctype html><html><body><p>${s}</p></body></html>`);
  return clean((document as unknown as Document).querySelector("p")?.textContent);
}
