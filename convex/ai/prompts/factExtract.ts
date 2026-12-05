import { z } from "zod";
import { FACT_TYPES } from "../../brain/types";
import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M06.4 fact extraction (architecture §5.3 step 4). Facts ground every later claim and the
 * fact-checker verifies drafts against them, so each one must quote its chunk word for word
 * (the caller drops facts whose quote isn't found). Chunks come from the client: untrusted.
 */

export type FactExtractVars = {
  /** "service page https://abc.example/implants" */
  label: string;
  businessName: string | null;
  chunks: Array<{ id: string; headingPath: string; text: string }>;
};

const TYPE_GUIDE = `Fact types:
- price: a price, fee, rate or price range (value keeps the currency and unit, e.g. "₹25,000–₹45,000 per implant")
- duration: how long something takes or lasts ("about 90 minutes", "2–3 visits")
- year: a year that matters (founded, established, since)
- count: a number of things (patients treated, branches, years of experience, staff)
- certification: a licence, accreditation or certification held
- award: an award or recognition received
- guarantee: a warranty, guarantee or promise with terms
- statistic: a measured result or rate (success rate, satisfaction score)
- team_credential: a named person's qualification or role ("Dr. A. Rao, BDS, MDS (Prosthodontics)")
- policy: a business policy (cancellation, refund, payment options, insurance accepted, opening hours)
- testimonial: a customer quote or review (value: a short neutral summary; quote: the review text)
- location_detail: an address, branch, service area or directions detail
- offering: a service or product the business offers (value: a one-line description)`;

export const factExtractPrompt = definePrompt<FactExtractVars>({
  task: "fact_extract",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou extract atomic, checkable facts about a business from chunks of its website and ` +
        "documents. A fact is one specific claim: one price, one year, one credential. Rules:\n" +
        "- subject: what the fact is about, as a short noun phrase (the service, product, person, branch or the business itself).\n" +
        "- value: the fact itself, short and specific. Keep numbers, currencies and units exactly as written.\n" +
        "- quote: the exact words from the chunk that state the fact, copied character for character (at most 300 characters).\n" +
        "- chunk: the id of the chunk the quote is from.\n" +
        "- confidence: 0–1, how clearly the text states it (1 = stated plainly; lower when vague or hedged).\n" +
        "- Skip vague marketing (\"best in town\", \"quality care\"), navigation text and anything about other businesses.\n" +
        "- If a chunk has no facts, return nothing for it. Never invent or infer facts.\n\n" +
        TYPE_GUIDE,
      cache: "1h",
    },
  ],
  user: ({ label, businessName, chunks }) =>
    `Extract the facts from these ${chunks.length} chunks of a ${label}` +
    `${businessName ? ` (business: ${businessName})` : ""}.\n\n` +
    untrusted(chunks.map((c) => ({ id: c.id, text: `Heading path: ${c.headingPath || "(none)"}\n\n${c.text}` }))),
});

export const factExtractSchema = z.object({
  facts: z.array(
    z.object({
      type: z.enum(FACT_TYPES),
      subject: z.string(),
      value: z.string(),
      quote: z.string(),
      chunk: z.string(),
      confidence: z.number(),
    }),
  ),
});

export type ExtractedFact = z.infer<typeof factExtractSchema>["facts"][number];
