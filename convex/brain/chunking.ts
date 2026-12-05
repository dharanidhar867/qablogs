/**
 * M06.2: heading-aware Markdown chunker (pure, no I/O).
 *
 * 1. Parse the Markdown into blocks: headings, paragraphs, lists (whole items), tables, code fences.
 * 2. Group blocks into sections at H1–H3 headings; each section knows its heading path.
 * 3. Split a section larger than `maxTokens` at block boundaries. A block that is itself too big is
 *    split inside: tables by row groups with the header repeated, lists by item, prose by sentence.
 *    When a split falls in prose, the next piece starts with ~`overlapTokens` from the end of the
 *    previous one (overlap only on mid-section splits).
 * 4. Merge neighbouring whole sections while one is under `minTokens` and the pair fits `maxTokens`.
 *
 * Token counts are estimates (no tokenizer in the Convex runtime); see `estimateTokens`.
 */

export type ChunkOptions = {
  minTokens: number;
  maxTokens: number;
  /** Tokens repeated from the previous piece when a section is split in prose. */
  overlapTokens?: number;
  /** Heading path root for text before the first heading (e.g. the page title). */
  rootTitle?: string;
};

export type Chunk = {
  /** "Services > Implants > Cost"; the root title when the chunk sits before any heading. */
  headingPath: string;
  position: number;
  text: string;
  tokenCount: number;
};

const DEFAULT_OVERLAP = 60;
const PATH_SEP = " > ";

/**
 * Rough token estimate. Latin text is about 4 characters per token; other scripts (Devanagari,
 * Tamil, …) tokenise far more densely, about 1 token per 1–2 characters, so they count double.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4 + other / 1.5);
}

// ── 1. Blocks ────────────────────────────────────────────────────────────────────────────

type Block =
  | { kind: "heading"; level: number; title: string; text: string }
  | { kind: "paragraph" | "code"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "table"; header: string[]; rows: string[] };

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s+/;
const FENCE = /^\s{0,3}(```|~~~)/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push({ kind: "paragraph", text: para.join("\n").trim() });
    para = [];
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];

    const fence = line.match(FENCE);
    if (fence) {
      flushPara();
      const out = [line];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) out.push(lines[i++]);
      if (i < lines.length) out.push(lines[i++]);
      blocks.push({ kind: "code", text: out.join("\n") });
      continue;
    }

    const h = line.match(HEADING);
    if (h) {
      flushPara();
      blocks.push({ kind: "heading", level: h[1].length, title: h[2].replace(/[*_`]/g, "").trim(), text: line.trim() });
      i++;
      continue;
    }

    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      flushPara();
      const header = [line, lines[i + 1]];
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(lines[i++]);
      blocks.push({ kind: "table", header, rows });
      continue;
    }

    if (LIST_ITEM.test(line)) {
      flushPara();
      const items: string[] = [];
      while (i < lines.length) {
        if (LIST_ITEM.test(lines[i])) {
          items.push(lines[i++]);
        } else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) {
          items[items.length - 1] += "\n" + lines[i++]; // continuation of the item
        } else if (!lines[i].trim() && LIST_ITEM.test(lines[i + 1] ?? "")) {
          i++; // blank line between items of a loose list
        } else break;
      }
      blocks.push({ kind: "list", items });
      continue;
    }

    if (!line.trim()) flushPara();
    else para.push(line);
    i++;
  }
  flushPara();
  return blocks.filter((b) => b.kind !== "paragraph" || b.text);
}

// ── 2. Sections ──────────────────────────────────────────────────────────────────────────

type Section = { path: string[]; blocks: Block[] };

function toSections(blocks: Block[]): Section[] {
  const sections: Section[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let current: Section = { path: [], blocks: [] };
  for (const b of blocks) {
    if (b.kind === "heading" && b.level <= 3) {
      sections.push(current);
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      stack.push({ level: b.level, title: b.title });
      current = { path: stack.map((s) => s.title), blocks: [b] };
    } else {
      current.blocks.push(b);
    }
  }
  sections.push(current);
  // A section holding nothing but its heading adds no content (its title lives on in child paths).
  return sections.filter((s) => s.blocks.some((b) => b.kind !== "heading"));
}

// ── 3. Splitting ─────────────────────────────────────────────────────────────────────────

/** A piece of a block that fits `max`; `prose` says whether overlap may be added after it. */
type Unit = { text: string; prose: boolean };

function blockText(b: Block): string {
  if (b.kind === "list") return b.items.join("\n");
  if (b.kind === "table") return [...b.header, ...b.rows].join("\n");
  return b.text;
}

/** Greedily packs strings into groups whose joined size stays ≤ max. */
function pack(parts: string[], max: number, sep: string, prefix: string[] = []): string[] {
  const groups: string[] = [];
  let cur: string[] = [];
  const size = (xs: string[]) => estimateTokens([...prefix, ...xs].join(sep));
  for (const p of parts) {
    if (cur.length && size([...cur, p]) > max) {
      groups.push([...prefix, ...cur].join(sep));
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length) groups.push([...prefix, ...cur].join(sep));
  return groups;
}

function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?।॥])\s+/).filter(Boolean);
}

/** Splits prose into pieces ≤ max: by sentence, then by word for a sentence that is too long. */
function splitProse(text: string, max: number): string[] {
  const parts = splitSentences(text).flatMap((s) => (estimateTokens(s) <= max ? [s] : pack(s.split(/\s+/), max, " ")));
  return pack(parts, max, " ");
}

function toUnits(b: Block, max: number): Unit[] {
  const text = blockText(b);
  if (estimateTokens(text) <= max) return [{ text, prose: b.kind === "paragraph" || b.kind === "list" }];
  switch (b.kind) {
    case "table":
      return pack(b.rows, max, "\n", b.header).map((t) => ({ text: t, prose: false }));
    case "list":
      return b.items.flatMap((item) =>
        estimateTokens(item) <= max ? [item] : splitProse(item, max),
      ).reduce<Unit[]>((units, item) => {
        const last = units[units.length - 1];
        if (last && estimateTokens(`${last.text}\n${item}`) <= max) last.text += `\n${item}`;
        else units.push({ text: item, prose: true });
        return units;
      }, []);
    case "code":
      return pack(text.split("\n"), max, "\n").map((t) => ({ text: t, prose: false }));
    default:
      return splitProse(text, max).map((t) => ({ text: t, prose: true }));
  }
}

/** The last sentences of `text` that fit in `tokens` (never the whole text). */
function tail(text: string, tokens: number): string {
  const sentences = splitSentences(text.replace(/\s+/g, " ").trim());
  const out: string[] = [];
  for (let i = sentences.length - 1; i > 0; i--) {
    const next = [sentences[i], ...out].join(" ");
    if (estimateTokens(next) > tokens) break;
    out.unshift(sentences[i]);
  }
  if (out.length) return out.join(" ");
  // One long sentence: take its last words.
  const words = text.trim().split(/\s+/);
  const picked: string[] = [];
  for (let i = words.length - 1; i > 0 && estimateTokens([words[i], ...picked].join(" ")) <= tokens; i--) picked.unshift(words[i]);
  return picked.join(" ");
}

type Piece = { path: string[]; text: string; tokens: number; whole: boolean };

function splitSection(s: Section, max: number, overlap: number): Piece[] {
  const units = s.blocks.flatMap((b) => toUnits(b, max));
  const whole = units.map((u) => u.text).join("\n\n");
  if (estimateTokens(whole) <= max) return [{ path: s.path, text: whole, tokens: estimateTokens(whole), whole: true }];

  const pieces: Piece[] = [];
  let cur: Unit[] = [];
  const flush = () => {
    const text = cur.map((u) => u.text).join("\n\n");
    pieces.push({ path: s.path, text, tokens: estimateTokens(text), whole: false });
  };
  for (const u of units) {
    if (cur.length && estimateTokens([...cur, u].map((x) => x.text).join("\n\n")) > max) {
      const last = cur[cur.length - 1];
      flush();
      cur = [];
      if (last.prose && u.prose && overlap > 0) {
        const lead = tail(last.text, overlap);
        if (lead && estimateTokens(`${lead}\n\n${u.text}`) <= max) cur.push({ text: `… ${lead}`, prose: true });
      }
    }
    cur.push(u);
  }
  if (cur.length) flush();
  return pieces;
}

// ── 4. Merging ───────────────────────────────────────────────────────────────────────────

function commonPath(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) out.push(a[i]);
  return out;
}

function mergeSmall(pieces: Piece[], min: number, max: number): Piece[] {
  const out: Piece[] = [];
  for (const p of pieces) {
    const prev = out[out.length - 1];
    if (prev && prev.whole && p.whole && (prev.tokens < min || p.tokens < min)) {
      const text = `${prev.text}\n\n${p.text}`;
      const tokens = estimateTokens(text);
      if (tokens <= max) {
        out[out.length - 1] = { path: commonPath(prev.path, p.path), text, tokens, whole: true };
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

// ── Entry point ──────────────────────────────────────────────────────────────────────────

export function chunk(markdown: string, opts: ChunkOptions): Chunk[] {
  const { minTokens, maxTokens, overlapTokens = DEFAULT_OVERLAP, rootTitle } = opts;
  if (!(maxTokens > 0) || minTokens > maxTokens) throw new Error(`Invalid chunk sizes: min ${minTokens}, max ${maxTokens}`);

  const sections = toSections(parseBlocks(markdown));
  const pieces = mergeSmall(
    sections.flatMap((s) => splitSection(s, maxTokens, overlapTokens)),
    minTokens,
    maxTokens,
  );
  return pieces
    .filter((p) => p.text.trim())
    .map((p, position) => ({
      headingPath: (p.path.length ? p.path : rootTitle ? [rootTitle] : []).join(PATH_SEP),
      position,
      text: p.text.trim(),
      tokenCount: p.tokens,
    }));
}
