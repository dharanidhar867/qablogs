import { describe, expect, test } from "vitest";
import { chunk, estimateTokens } from "./chunking";

const OPTS = { minTokens: 300, maxTokens: 800 };

/** A paragraph of about `tokens` estimated tokens, made of numbered sentences. */
function prose(tokens: number, tag = "S"): string {
  const sentences: string[] = [];
  for (let i = 0; estimateTokens(sentences.join(" ")) < tokens; i++) sentences.push(`${tag}${i} is a plain sentence about dental care.`);
  return sentences.join(" ");
}

describe("estimateTokens", () => {
  test("Latin is about 4 characters per token; Indic scripts count more densely", () => {
    expect(estimateTokens("abcd".repeat(100))).toBe(100);
    const hindi = "दंत प्रत्यारोपण की लागत";
    expect(estimateTokens(hindi)).toBeGreaterThan(hindi.length / 4);
  });
});

describe("chunk", () => {
  test("empty input gives no chunks; bad sizes throw", () => {
    expect(chunk("", OPTS)).toEqual([]);
    expect(chunk("   \n\n  ", OPTS)).toEqual([]);
    expect(() => chunk("x", { minTokens: 900, maxTokens: 800 })).toThrow(/Invalid chunk sizes/);
  });

  test("heading paths follow H1–H3; H4+ stay inside their section", () => {
    const md = [
      "# Services",
      prose(350, "A"),
      "## Implants",
      prose(350, "B"),
      "### Cost",
      prose(350, "C"),
      "#### Payment plans",
      "EMI available.",
      "## Whitening",
      prose(350, "D"),
    ].join("\n\n");
    const chunks = chunk(md, OPTS);
    expect(chunks.map((c) => c.headingPath)).toEqual([
      "Services",
      "Services > Implants",
      "Services > Implants > Cost",
      "Services > Whitening",
    ]);
    expect(chunks[2].text).toContain("#### Payment plans");
    expect(chunks[2].text.startsWith("### Cost")).toBe(true);
    expect(chunks.map((c) => c.position)).toEqual([0, 1, 2, 3]);
  });

  test("text before the first heading uses the root title", () => {
    const chunks = chunk(`${prose(400)}\n\n## About\n\n${prose(400, "Z")}`, { ...OPTS, rootTitle: "ABC Dental" });
    expect(chunks[0].headingPath).toBe("ABC Dental");
    expect(chunks[1].headingPath).toBe("About");
  });

  test("small sibling sections merge up to the max, under their common parent", () => {
    const md = ["# FAQ", "## Does it hurt?", "Not much.", "## How long?", "About an hour.", "## Cost?", "From ₹25,000."].join("\n\n");
    const chunks = chunk(md, OPTS);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toBe("FAQ");
    expect(chunks[0].text).toContain("From ₹25,000.");
  });

  test("a long section splits under the max, with overlap only in prose", () => {
    const md = `## Implants\n\n${prose(1000, "P")}\n\n${prose(1000, "Q")}`;
    const chunks = chunk(md, OPTS);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(800);
      expect(c.headingPath).toBe("Implants");
    }
    // Each later piece starts with the end of the previous one.
    expect(chunks[1].text.startsWith("… ")).toBe(true);
    const lead = chunks[1].text.slice(2).split(". ")[0];
    expect(chunks[0].text).toContain(lead);
  });

  test("a table that fits is never cut", () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| Treatment ${i} | ₹${1000 + i} |`);
    const table = ["| Treatment | Price |", "| --- | --- |", ...rows].join("\n");
    const md = `## Prices\n\n${prose(500)}\n\n${table}\n\n${prose(500, "T")}`;
    const chunks = chunk(md, OPTS);
    const holder = chunks.filter((c) => c.text.includes("| Treatment 0 |"));
    expect(holder).toHaveLength(1);
    expect(holder[0].text).toContain("| Treatment 29 |");
  });

  test("a table bigger than the max splits by rows with the header repeated", () => {
    const rows = Array.from({ length: 300 }, (_, i) => `| Treatment number ${i} with a long name | ₹${1000 + i} |`);
    const md = ["## Prices", "| Treatment | Price |", "| --- | --- |", ...rows].join("\n");
    const chunks = chunk(md, OPTS);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.filter((c) => c.text.includes("₹"))) {
      expect(c.text).toContain("| Treatment | Price |\n| --- | --- |");
      expect(c.tokenCount).toBeLessThanOrEqual(800);
      expect(c.text.startsWith("… ")).toBe(false);
    }
    const all = chunks.map((c) => c.text).join("\n");
    for (const r of [rows[0], rows[150], rows[299]]) expect(all).toContain(r);
  });

  test("list items are never cut in the middle", () => {
    const items = Array.from({ length: 120 }, (_, i) => `- Item ${i}: a service we offer with a short description.\n  Continued detail for item ${i}.`);
    const chunks = chunk(`## Services\n\n${items.join("\n")}`, OPTS);
    expect(chunks.length).toBeGreaterThan(1);
    // Every item appears whole (with its continuation line) in some chunk.
    for (const item of items) expect(chunks.some((c) => c.text.includes(item))).toBe(true);
  });

  test("code fences stay whole and headings inside them are not headings", () => {
    const md = ["## Setup", "```", "# not a heading", "npm install", "```", "Done."].join("\n");
    const chunks = chunk(md, OPTS);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toBe("Setup");
    expect(chunks[0].text).toContain("# not a heading\nnpm install");
  });

  test("a heading with no content of its own adds no chunk", () => {
    const chunks = chunk(`# Services\n\n## Implants\n\n${prose(400)}`, OPTS);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toBe("Services > Implants");
  });

  test("one enormous sentence still splits under the max", () => {
    const md = `## Blob\n\n${"word ".repeat(5000)}`;
    const chunks = chunk(md, OPTS);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(800);
    expect(chunks.length).toBeGreaterThan(5);
  });

  test("Hindi prose splits on the danda", () => {
    const sentence = "हमारे क्लिनिक में दंत प्रत्यारोपण उपलब्ध है।";
    const md = `## सेवाएँ\n\n${Array.from({ length: 200 }, () => sentence).join(" ")}`;
    const chunks = chunk(md, OPTS);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(800);
      expect(c.text.replace(/^… /, "").trimEnd().endsWith("।")).toBe(true);
    }
  });
});
