import { z } from "zod";

/**
 * M06 Business Brain: shared types. The app imports these from `@/convex/brain/types`.
 *
 * `BusinessProfile` is both the stored shape (businessProfiles.data, validated on every write) and
 * the structured-output schema for profile synthesis (M06.6). For the second use it follows strict
 * JSON-schema rules: every field is required, and an absent value is `null`, not a missing key.
 * Ranges (formality 1–5) are checked by `parseBusinessProfile`, not in the JSON schema, because
 * strict structured output doesn't accept every keyword.
 */

// ── Enums ────────────────────────────────────────────────────────────────────────────────

export const FACT_TYPES = [
  "price",
  "duration",
  "year",
  "count",
  "certification",
  "award",
  "guarantee",
  "statistic",
  "team_credential",
  "policy",
  "testimonial",
  "location_detail",
  "offering",
] as const;
export type FactType = (typeof FACT_TYPES)[number];

export const FACT_STATUSES = ["extracted", "verified", "conflict", "rejected"] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

/** How far a chunk or fact is trusted, highest first. */
export const TRUST_LEVELS = ["owner", "document", "site", "third_party"] as const;
export type Trust = (typeof TRUST_LEVELS)[number];

/** Higher number = more trusted (owner input > uploaded document > the site's pages > others). */
export const TRUST_RANK: Record<Trust, number> = { owner: 3, document: 2, site: 1, third_party: 0 };

/** The trust of content from a source, by `sources.kind`. */
export function trustForSourceKind(kind: "page" | "document" | "owner_input"): Trust {
  return kind === "owner_input" ? "owner" : kind === "document" ? "document" : "site";
}

export const PROFILE_STATUSES = ["draft", "confirmed", "superseded"] as const;
export type ProfileStatus = (typeof PROFILE_STATUSES)[number];

// ── BusinessProfile (architecture §5.2) ──────────────────────────────────────────────────

const str = z.string();
const strList = z.array(z.string());

export const businessProfileSchema = z.object({
  identity: z.object({
    name: str,
    legalName: str.nullable(),
    tagline: str.nullable(),
    foundedYear: z.number().int().nullable(),
    businessType: str.describe("e.g. clinic, agency, retailer, manufacturer, consultancy"),
    industry: str,
    subIndustry: str.nullable(),
  }),
  offerings: z.array(
    z.object({
      name: str,
      category: str,
      description: str,
      priceInfo: str.nullable().describe("as stated by the business, e.g. '₹25,000–₹45,000 per implant'"),
      url: str.nullable(),
      differentiators: strList,
      sourceIds: strList.describe("ids of the sources this offering was found in"),
    }),
  ),
  locations: z.array(
    z.object({
      city: str,
      region: str.nullable(),
      country: str,
      serviceArea: str.nullable(),
      isHQ: z.boolean(),
    }),
  ),
  audiences: z.array(
    z.object({
      persona: str,
      painPoints: strList,
      goals: strList,
      objections: strList,
      sophistication: z.enum(["novice", "intermediate", "expert"]),
    }),
  ),
  positioning: z.object({
    usp: strList,
    proofPoints: z.array(z.object({ claim: str, factId: str.nullable() })),
    competitorsNamed: strList,
  }),
  voice: z.object({
    tone: strList,
    formality: z.number().int().describe("1 = very casual … 5 = very formal"),
    perspective: z.enum(["we", "I", "third"]),
    readingLevel: str.describe("e.g. 'plain, grade 8' or 'technical, professional readers'"),
    doList: strList,
    dontList: strList,
    sampleParagraphs: strList.describe("real paragraphs quoted verbatim from the business's own copy"),
  }),
  rules: z.object({
    bannedWords: strList,
    bannedClaims: strList,
    requiredDisclaimers: strList,
    ymylCategories: z.array(z.enum(["health", "finance", "legal", "safety"])),
  }),
  conversion: z.object({
    primaryCTA: z.object({ text: str, url: str.nullable() }).nullable(),
    secondaryCTAs: z.array(z.object({ text: str, url: str.nullable() })),
    leadMagnets: strList,
  }),
  linkTargets: z.array(
    z.object({
      url: str,
      title: str,
      pageType: str,
      priority: z.number().int().describe("1 = most important"),
    }),
  ),
  contentPillars: z.array(z.object({ name: str, description: str, relatedOfferings: strList })),
  gaps: z.array(z.object({ offering: str, reason: str }).describe("an offering with no blog coverage yet")),
});

export type BusinessProfile = z.infer<typeof businessProfileSchema>;

/** Checks the stored-profile rules that the JSON schema leaves out. Returns problems (empty = ok). */
export function profileProblems(p: BusinessProfile): string[] {
  const problems: string[] = [];
  if (!p.identity.name.trim()) problems.push("identity.name is empty");
  if (p.voice.formality < 1 || p.voice.formality > 5) problems.push("voice.formality must be 1–5");
  p.linkTargets.forEach((t, i) => {
    if (t.priority < 1) problems.push(`linkTargets[${i}].priority must be ≥ 1`);
  });
  return problems;
}

/** Parses and checks a profile before it is stored. Throws an Error naming the problems. */
export function parseBusinessProfile(data: unknown): BusinessProfile {
  const parsed = businessProfileSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid BusinessProfile: ${issues.join("; ")}`);
  }
  const problems = profileProblems(parsed.data);
  if (problems.length) throw new Error(`Invalid BusinessProfile: ${problems.join("; ")}`);
  return parsed.data;
}

// ── Retrieval contract (M06.9) ───────────────────────────────────────────────────────────

/** One piece of evidence handed to briefs and drafts; drafts cite it by `id`. */
export type EvidenceItem = {
  /** "chunk:<id>" or "fact:<id>" */
  id: string;
  text: string;
  sourceUrl?: string;
  trust: Trust;
  /** Rerank score (chunks) for the admin playground; facts have none. */
  score?: number;
};
