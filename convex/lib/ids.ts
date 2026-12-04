/** Idempotency keys and URL normalisation. Pure; safe in every runtime. */

/** sha256 hex of the parts joined by "\u001f". Use for idempotency and content hashes. */
export async function hashKey(...parts: Array<string | number>): Promise<string> {
  const data = new TextEncoder().encode(parts.map(String).join("\u001f"));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const TRACKING_PARAMS = new Set([
  "gclid",
  "fbclid",
  "msclkid",
  "dclid",
  "yclid",
  "mc_cid",
  "mc_eid",
  "_ga",
  "_gl",
  "igshid",
]);

/**
 * Normalise a URL for de-duplication: lower-case scheme/host (URL does this),
 * drop fragment, default ports, tracking params and trailing slash (except root),
 * sort remaining query params. Throws INVALID_ARGUMENT-style Error on bad input.
 */
export function normaliseUrl(input: string): string {
  const raw = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme: ${url.protocol}`);
  }
  url.hash = "";
  url.username = "";
  url.password = "";
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
    url.port = "";
  }
  url.hostname = url.hostname.replace(/\.$/, "");

  const kept = [...url.searchParams.entries()]
    .filter(([k]) => !k.toLowerCase().startsWith("utm_") && !TRACKING_PARAMS.has(k.toLowerCase()))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  url.search = "";
  for (const [k, v] of kept) url.searchParams.append(k, v);

  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

/** Registrable-ish domain for display/dedupe: hostname without a leading "www.". */
export function domainOf(url: string): string {
  return new URL(normaliseUrl(url)).hostname.replace(/^www\./, "");
}
