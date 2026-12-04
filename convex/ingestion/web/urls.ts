import { normaliseUrl } from "../../lib/ids";

/** URL helpers for discovery and link extraction. Pure. */

/** File types that are never HTML pages (documents go through M05 uploads instead). */
const NON_HTML_EXT =
  /\.(pdf|docx?|xlsx?|pptx?|zip|gz|rar|7z|tar|mp3|mp4|m4a|mov|avi|wmv|webm|jpe?g|png|gif|webp|svg|ico|bmp|tiff?|css|js|mjs|json|xml|txt|csv|woff2?|ttf|eot|exe|dmg|apk)$/i;

/** True if `host` is the site's domain, with or without "www.". */
export function isSameSite(domain: string, host: string): boolean {
  return host.toLowerCase().replace(/^www\./, "") === domain;
}

/**
 * Resolve `href` against `base`, normalise, and keep it only if it's an http(s) page on the
 * site. Returns null for other hosts, non-HTML files, mailto:, javascript:, etc.
 */
export function sitePageUrl(domain: string, href: string, base?: string): string | null {
  const raw = href.trim();
  if (!raw || /^(mailto|tel|javascript|data|sms|ftp):/i.test(raw) || raw.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!isSameSite(domain, url.hostname)) return null;
  if (NON_HTML_EXT.test(url.pathname)) return null;
  try {
    return normaliseUrl(url.toString());
  } catch {
    return null;
  }
}

/** Path depth: "/" = 0, "/a" = 1, "/a/b" = 2. */
export function pathDepth(url: string): number {
  return new URL(url).pathname.split("/").filter(Boolean).length;
}

/** robots-parser user-agent token from the full UA ("BlogEngineBot/0.1 (+…)" → "BlogEngineBot"). */
export function botToken(userAgent: string): string {
  return userAgent.split(/[/\s]/)[0] || "BlogEngineBot";
}
