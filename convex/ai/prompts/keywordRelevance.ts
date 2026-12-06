import { z } from "zod";
import { block, definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M07.6 keyword relevance (task keyword_relevance, Haiku 5.5 low; architecture §6.3 step 4): a 0–1
 * score per keyword for "would content on this search bring this business potential customers?".
 * Up to `seo.relevanceBatch` (200) keywords per call, numbered so the answer stays short.
 *
 * The profile and the keywords (from DataForSEO and competitors) are untrusted material.
 */

export type KeywordRelevanceVars = {
  market: { language: string; country: string; local: boolean; cities: string[] };
  profile: string;
  keywords: string[];
};

export const keywordRelevancePrompt = definePrompt<KeywordRelevanceVars>({
  task: "keyword_relevance",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}

You judge search keywords for a small or medium business that will publish blog posts to win customers from Google. For each numbered keyword, give relevance from 0 to 1: how likely is it that a person searching this is, or could become, a customer of this business, and that the business can credibly write about it?

- 0.9–1: directly about what the business sells, or a problem it solves, for people it serves.
- 0.6–0.8: a closely related question or comparison its customers have.
- 0.3–0.5: loosely related; the reader is unlikely to buy from this business.
- 0–0.2: unrelated, another industry, a job search, a different place than the business serves (for a local business), adult, or about a specific other company or product the business doesn't sell.

Return every number exactly once.`,
      cache: "1h",
    },
  ],
  user: (v) =>
    [
      block("market", v.market),
      "The business profile:",
      untrusted([{ id: "profile", text: v.profile }]),
      "Keywords:",
      untrusted([{ id: "keywords", text: v.keywords.map((k, i) => `${i + 1}. ${k}`).join("\n") }]),
      `Score all ${v.keywords.length} keywords.`,
    ].join("\n\n"),
});

export const keywordRelevanceSchema = z.object({
  scores: z.array(z.object({ n: z.number().int().describe("the keyword's number"), relevance: z.number() })),
});
