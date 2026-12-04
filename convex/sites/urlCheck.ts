import type { AppErrorData } from "../lib/errors";
import { sameSite } from "./rules";

/**
 * Turn the homepage fetch (or its error) into the owner-facing URL check result. Pure, so the
 * cases are unit-tested; the fetch itself is in sites/actions.ts.
 */

export type UrlCheckResult = {
  status: "ok" | "failed";
  message?: string;
  httpStatus?: number;
  canonicalOrigin?: string;
};

/** Statuses that mean "the site exists but turned our bot away". Ingestion escalates to a browser fetch. */
const BOT_BLOCK_STATUSES = new Set([401, 403, 406, 429, 503]);

export function interpretFetch(domain: string, res: { status: number; finalUrl: string }): UrlCheckResult {
  const final = new URL(res.finalUrl);
  if (!sameSite(domain, final.hostname)) {
    return {
      status: "failed",
      httpStatus: res.status,
      message: `${domain} redirects to ${final.hostname}. Add ${final.hostname.replace(/^www\./, "")} instead if that's your site.`,
    };
  }
  const canonicalOrigin = final.origin;
  if (res.status >= 200 && res.status < 400) return { status: "ok", httpStatus: res.status, canonicalOrigin };
  if (BOT_BLOCK_STATUSES.has(res.status)) {
    return {
      status: "ok",
      httpStatus: res.status,
      canonicalOrigin,
      message: `Your site answered HTTP ${res.status} to our check (it may block bots). We'll read it with a browser-based fetch.`,
    };
  }
  if (res.status === 404) return { status: "failed", httpStatus: 404, message: "Your homepage returned 404 (not found)." };
  return { status: "failed", httpStatus: res.status, message: `Your homepage returned an error (HTTP ${res.status}). Try again later.` };
}

export function interpretError(domain: string, data: AppErrorData | null): UrlCheckResult {
  if (!data) return { status: "failed", message: "We couldn't reach your site. Try again later." };
  switch (data.code) {
    case "SSRF_BLOCKED":
      return { status: "failed", message: `${domain} points to a private or disallowed address.` };
    case "FETCH_TOO_LARGE":
      // Reachable, just a very heavy homepage.
      return { status: "ok", message: "Your homepage is unusually large; we'll still read it." };
    case "FETCH_FAILED":
      if (/DNS lookup failed|No addresses/.test(data.message)) {
        return { status: "failed", message: `We couldn't find ${domain}. Check the spelling, or that the domain is live.` };
      }
      if (/timed out/i.test(data.message)) return { status: "failed", message: "Your site took too long to respond. Try again later." };
      if (/Too many redirects/.test(data.message)) return { status: "failed", message: "Your homepage redirects in a loop." };
      return { status: "failed", message: "We couldn't connect to your site. Try again later." };
    default:
      return { status: "failed", message: "We couldn't reach your site. Try again later." };
  }
}
