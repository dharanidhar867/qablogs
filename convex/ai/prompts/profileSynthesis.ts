import { block, definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M06.6 Business Profile synthesis (architecture §5.3 step 5): Opus 5.5, effort high, once per
 * site and on major refreshes. Output: `businessProfileSchema` (convex/brain/types.ts).
 *
 * Trusted: the site settings and the brand kit (entered by the owner in our app), and a previously
 * confirmed profile. Untrusted: summaries, facts and copy, which all come from the client's site
 * and files. The caller checks ids, URLs and quoted paragraphs against real data afterwards.
 */

export type ProfileSynthesisVars = {
  site: { domain: string; language: string; country: string };
  brandKit: { bannedWords: string[]; bannedClaims: string[]; requiredDisclaimers: string[] } | null;
  /** The last confirmed profile, when re-synthesising: owner-confirmed details carry over. */
  previous: object | null;
  /** One line per source: id, type, URL or file, then its summary. */
  summaries: Array<{ id: string; text: string; source?: string }>;
  /** One line per fact: id, type, subject, value, trust, status. */
  facts: string;
  /** The strongest original copy (home, about, services…), verbatim, within the token budget. */
  copy: Array<{ id: string; text: string; source?: string }>;
  /** Pages that may be used as link targets. */
  pages: string;
};

export const profileSynthesisPrompt = definePrompt<ProfileSynthesisVars>({
  task: "profile_synthesis",
  version: "v2",
  // The full profile schema compiles to a grammar Anthropic and Azure both reject as too large
  // (each section alone is fine; the total isn't), so it travels in the prompt. v2: this switch.
  structuredOutput: "prompt",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}

You build the Business Profile of a small or medium business from what we collected about it: page and document summaries, a ledger of extracted facts, and the business's own copy. Every blog post we later write for this business is written from this profile, so it must be specific, accurate and grounded in the material. Never invent offerings, prices, places, people, credentials or claims. When the material doesn't say, use null or an empty list.

Field guidance:
- identity: the business's own name as it presents itself. businessType is what kind of business it is (clinic, agency, retailer, manufacturer…). foundedYear only if stated.
- offerings: every distinct service or product line the business sells, merged across pages (no duplicates). priceInfo exactly as the business states it, else null. url: the business's page for that offering, chosen from the page list. sourceIds: ids of the summaries ("s:…") the offering appears in.
- locations: where the business operates; isHQ for the main location; serviceArea when it serves a wider area.
- audiences: 1–4 personas the business actually serves, with their pain points, goals and objections as the material suggests. sophistication: how much the persona already knows.
- positioning: usp is what genuinely sets this business apart according to the material. proofPoints: concrete claims backed by a fact; factId is the fact's id ("f:…") or null. competitorsNamed only if the material names competitors.
- voice: describe how the business writes. tone: 2–5 adjectives. formality: 1 (very casual) to 5 (very formal). perspective: "we" if it speaks as we/our, "I" for a sole practitioner speaking personally, "third" if it describes itself by name. readingLevel in plain words. doList and dontList: concrete writing instructions that follow from its copy. sampleParagraphs: 2–4 paragraphs copied word for word from the business's own copy that best show its voice (never edit them; they are checked).
- rules: bannedWords, bannedClaims and requiredDisclaimers must include everything from the brand kit, plus anything the material clearly requires (for example a medical or financial disclaimer). ymylCategories: health, finance, legal or safety when the business's topics could affect someone's health, money, legal standing or safety.
- conversion: primaryCTA is the main action the site asks visitors to take (text as written, with its URL from the page list); secondaryCTAs the others; leadMagnets: free guides, checklists or offers, if any.
- linkTargets: the 5–25 most useful pages to link to from blog posts (offerings, pricing, booking, location, about), only URLs from the page list. priority 1 is most important.
- contentPillars: 3–6 themes the business can credibly write about, tied to its offerings.
- gaps: offerings that no existing blog post covers yet (blog posts appear in the summaries as blog_post).

If a previously confirmed profile is given, the owner has approved it: keep its details unless the new material clearly shows they changed.`,
      cache: "1h",
    },
  ],
  user: (v) =>
    [
      block("site", v.site),
      v.brandKit ? block("brand_kit", v.brandKit) : "There is no brand kit.",
      v.previous ? block("previous_confirmed_profile", v.previous) : "",
      "Pages that may be used as link targets (URL | type | title):",
      untrusted([{ id: "pages", text: v.pages || "(none)" }]),
      "Fact ledger (id | type | subject | value | trust | status):",
      untrusted([{ id: "facts", text: v.facts || "(no facts)" }]),
      "Summaries of the business's pages, documents and owner notes:",
      untrusted(v.summaries),
      "The business's own copy, verbatim:",
      untrusted(v.copy),
      "Write the Business Profile.",
    ]
      .filter(Boolean)
      .join("\n\n"),
});
