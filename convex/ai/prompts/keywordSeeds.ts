import { z } from "zod";
import { block, definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M07.5 keyword seeds (task keyword_seeds, Sonnet 5.5 medium; architecture §6.3 step 1): the short
 * search terms for each offering (head terms, which get the city and modifier variants) and 30–60
 * extra search phrases from the audiences' pain points, goals and questions, to catch the
 * informational topics that offering × location seeds miss. They are only seeds: DataForSEO expands
 * and measures them, and the relevance filter (M07.6) judges the results.
 *
 * The profile is owner-confirmed but was built from the client's site, so it goes in as untrusted
 * material. The site's market (language, country) is ours: trusted.
 */

export type KeywordSeedsVars = {
  market: { language: string; country: string; local: boolean; cities: string[] };
  /** The confirmed profile's relevant parts, as JSON text. */
  profile: string;
  /** Seeds already built from offerings, so the model adds different ones. */
  existing: string[];
};

export const keywordSeedsPrompt = definePrompt<KeywordSeedsVars>({
  task: "keyword_seeds",
  // v2: also returns headTerms, the short names people search each offering by.
  version: "v2",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}

You are an SEO strategist planning blog content for a small or medium business. Return two things.

1. headTerms: for each offering, 1 to 3 short generic search terms (1 to 4 words) that people use for that kind of service or product, whatever the business calls it. For an offering named "AI receptionists and voice agents" that is "ai receptionist", "ai voice agent", "ai phone answering". No modifiers like cost, best or a city; we add those.

2. keywords: 30 to 60 search phrases that the business's potential customers type into Google before they buy: their problems, questions, comparisons, costs, how-tos and worries, taken from the audiences, pain points, goals, objections and offerings in the profile.

Rules for both:
- Write each phrase the way a searcher types it: lowercase, at most 7 words (head terms at most 4), no punctuation except an apostrophe, in the market's language.
- Prefer informational and commercial phrases ("how long do dental implants last", "implants vs bridges") over the plain offering names, which we already have (listed as existing seeds: don't repeat them or trivially reword them).
- Stay inside what the business actually offers and who it serves. No competitor or brand names, no phrases about the business itself by name.
- For a local business, add a city to at most a quarter of the phrases; most questions are asked without one.
- Never invent offerings, prices or claims.`,
      cache: "1h",
    },
  ],
  user: (v) =>
    [
      block("market", v.market),
      "The business profile:",
      untrusted([{ id: "profile", text: v.profile }]),
      block("existing_seeds", v.existing.length ? v.existing.join("\n") : "(none)"),
      "Return the head terms and the search phrases.",
    ].join("\n\n"),
});

export const keywordSeedsSchema = z.object({
  headTerms: z.array(z.object({ offering: z.string(), terms: z.array(z.string()).describe("1–3 short generic search terms") })),
  keywords: z.array(z.string()).describe("30–60 search phrases"),
});
