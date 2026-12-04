/** M03.3 brand kit limits and list cleaning. Pure; shared with the portal form. */

export const MAX_COLORS = 8;
export const MAX_MEDIA = 50;
export const LIST_LIMITS = {
  bannedWords: { items: 200, length: 80 },
  bannedClaims: { items: 100, length: 300 },
  requiredDisclaimers: { items: 20, length: 500 },
} as const;
export type ListField = keyof typeof LIST_LIMITS;

/** Images we accept. No SVG: it can carry script and is served from our storage domain. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

/** "#ABC" / "abc" / "#aabbcc" → "#aabbcc". Returns an error message for anything else. */
export function normaliseColor(input: string): string | { error: string } {
  const m = input.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return { error: `Not a hex colour: ${input}` };
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${hex.toLowerCase()}`;
}

export function normaliseColors(colors: string[]): string[] | { error: string } {
  if (colors.length > MAX_COLORS) return { error: `At most ${MAX_COLORS} colours` };
  const out: string[] = [];
  for (const c of colors) {
    const n = normaliseColor(c);
    if (typeof n !== "string") return n;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Trim, drop empties and case-insensitive duplicates, enforce the field's limits. */
export function cleanList(field: ListField, items: string[]): string[] | { error: string } {
  const { items: maxItems, length } = LIST_LIMITS[field];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = raw.trim().replace(/\s+/g, " ");
    if (!item) continue;
    if (item.length > length) return { error: `Each entry must be at most ${length} characters` };
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  if (out.length > maxItems) return { error: `At most ${maxItems} entries` };
  return out;
}

export function checkImage(meta: { contentType?: string; size: number } | null, maxBytes: number): string | null {
  if (!meta) return "Upload not found";
  if (!meta.contentType || !(IMAGE_TYPES as readonly string[]).includes(meta.contentType)) {
    return "Use a PNG, JPEG, WebP or GIF image";
  }
  if (meta.size > maxBytes) return `Image must be under ${Math.round(maxBytes / 1024 / 1024)} MB`;
  return null;
}
