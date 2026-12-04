import { defineTable } from "convex/server";
import { v } from "convex/values";

/** M03 Onboarding & Integrations tables. Composed into convex/schema.ts. */

export const siteStatusValidator = v.union(
  v.literal("onboarding"),
  v.literal("ingesting"),
  v.literal("ingest_failed"),
  v.literal("brain_review"),
  v.literal("active"),
  v.literal("paused"),
);

export const cadenceValidator = v.object({
  postsPerWeek: v.number(),
  /** ISO weekdays: 1 = Monday … 7 = Sunday. One post per listed day. */
  weekdays: v.array(v.number()),
  publishHourLocal: v.number(),
});

export const localeValidator = v.object({
  /** ISO 639-1, e.g. "en". */
  language: v.string(),
  /** ISO 3166-1 alpha-2, e.g. "IN". */
  countryCode: v.string(),
  /** DataForSEO / Google Ads geo target for the country (2000 + ISO numeric). */
  dataforseoLocationCode: v.number(),
});

export const approvalPolicyValidator = v.union(
  v.literal("every_post"),
  v.literal("auto_after_days"),
  v.literal("auto_standard_only"),
  v.literal("auto_all"),
);

export const publishModeValidator = v.union(v.literal("draft_first"), v.literal("live"));

export const imageStyleValidator = v.union(
  v.literal("photo"),
  v.literal("flat_illustration"),
  v.literal("3d"),
  v.literal("isometric"),
  v.literal("mixed"),
);

export const integrationKindValidator = v.union(
  v.literal("gsc"),
  v.literal("wordpress"),
  v.literal("webflow"),
  v.literal("shopify"),
  v.literal("ghost"),
  v.literal("github"),
  v.literal("manual"),
);

export const siteTables = {
  sites: defineTable({
    orgId: v.id("organizations"),
    /** Host without "www.", e.g. "example.com". */
    domain: v.string(),
    /** Set by the URL check: origin after redirects, e.g. "https://www.example.com". */
    canonicalOrigin: v.optional(v.string()),
    /** Detected by M04: wordpress | shopify | webflow | nextjs | wix | squarespace | spa | unknown. */
    platform: v.optional(v.string()),
    status: siteStatusValidator,
    cadence: cadenceValidator,
    /** IANA, e.g. "Asia/Kolkata". */
    timezone: v.string(),
    locale: localeValidator,
    approvalPolicy: approvalPolicyValidator,
    autoApproveDays: v.optional(v.number()),
    publishMode: publishModeValidator,
    profileVersion: v.optional(v.number()),
    /** Latest URL check (sites.actions.validateUrl). Ingestion needs status "ok". */
    urlCheck: v.object({
      status: v.union(v.literal("pending"), v.literal("ok"), v.literal("failed")),
      checkedAt: v.optional(v.number()),
      /** Failure reason, or a warning on "ok" (e.g. the site blocks bots: ingestion uses a browser fetch). */
      message: v.optional(v.string()),
      httpStatus: v.optional(v.number()),
    }),
    /**
     * Present when another org already has this domain: staff must approve before ingestion
     * (M03 acceptance). Never reveals the other org to the client.
     */
    review: v.optional(
      v.object({
        status: v.union(v.literal("pending"), v.literal("approved"), v.literal("rejected")),
        reason: v.string(),
        decidedBy: v.optional(v.id("users")),
        decidedAt: v.optional(v.number()),
      }),
    ),
    createdBy: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_org", ["orgId"])
    .index("by_org_domain", ["orgId", "domain"])
    // Global on purpose: cross-org duplicate detection (staff review). Never queried for clients.
    .index("by_domain", ["domain"])
    .index("by_review_status", ["review.status"]),

  /** Connections (GSC, CMS). Connect flows land with M03.5 (Google) and M03.6 (WordPress). */
  integrations: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    kind: integrationKindValidator,
    status: v.union(v.literal("pending"), v.literal("connected"), v.literal("error"), v.literal("revoked")),
    credentialId: v.optional(v.id("credentials")),
    /** Per kind, e.g. { gscProperty: "sc-domain:example.com" } or { wpBaseUrl, wpUser }. Never secrets. */
    config: v.any(),
    lastCheckedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  }).index("by_site_kind", ["siteId", "kind"]),

  brandKits: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    logoStorageId: v.optional(v.id("_storage")),
    /** Hex colours, "#rrggbb". */
    colors: v.array(v.string()),
    imageStyle: imageStyleValidator,
    bannedWords: v.array(v.string()),
    bannedClaims: v.array(v.string()),
    requiredDisclaimers: v.array(v.string()),
    /** The client's own photos (bounded: brandKits/rules.ts MAX_MEDIA). */
    mediaLibrary: v.array(v.id("_storage")),
    updatedAt: v.number(),
  }).index("by_site", ["siteId"]),

  competitors: defineTable({
    orgId: v.id("organizations"),
    siteId: v.id("sites"),
    domain: v.string(),
    source: v.union(v.literal("owner"), v.literal("derived")),
    active: v.boolean(),
    createdAt: v.number(),
  }).index("by_site_domain", ["siteId", "domain"]),
};
