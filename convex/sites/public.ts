import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { orgMutation, orgQuery } from "../lib/functions";
import { getSetting } from "../lib/settings";
import { requireRole } from "../lib/tenancy";
import { startSiteIngestion } from "../ingestion/web/start";
import { ensureSlots } from "../planning/slots";
import { getOwnSite } from "./access";
import { DEFAULT_CADENCE, normaliseCadence, parseLocale, parseSiteUrl, validateCadence, validateTimezone } from "./rules";
import { approvalPolicyValidator, cadenceValidator, publishModeValidator } from "./schema";

/** M03.1 sites: portal functions. Site settings are owner-only; every read is org-scoped. */

/** What the portal sees of a site. The review never names the other organization. */
function toView(s: Doc<"sites">) {
  return {
    id: s._id,
    domain: s.domain,
    canonicalOrigin: s.canonicalOrigin ?? null,
    platform: s.platform ?? null,
    status: s.status,
    cadence: s.cadence,
    timezone: s.timezone,
    locale: s.locale,
    approvalPolicy: s.approvalPolicy,
    autoApproveDays: s.autoApproveDays ?? null,
    publishMode: s.publishMode,
    urlCheck: s.urlCheck,
    review: s.review ? { status: s.review.status } : null,
    /** Ingestion may start (or retry) once the URL check passed and no review blocks it. */
    readyForIngestion:
      (s.status === "onboarding" || s.status === "ingest_failed") && s.urlCheck.status === "ok" && (!s.review || s.review.status === "approved"),
    createdAt: s.createdAt,
  };
}
export type SiteView = ReturnType<typeof toView>;

export const list = orgQuery({
  args: {},
  handler: async (ctx) => {
    const sites = await ctx.db
      .query("sites")
      .withIndex("by_org", (q) => q.eq("orgId", ctx.org._id))
      .take(100);
    return sites.map(toView);
  },
});

/**
 * One site, by id from the URL. A malformed or unknown id returns null (the page shows "not
 * found"); another org's site still throws FORBIDDEN.
 */
export const get = orgQuery({
  args: { siteId: v.string() },
  handler: async (ctx, { siteId }) => {
    const id = ctx.db.normalizeId("sites", siteId);
    if (!id || !(await ctx.db.get(id))) return null;
    return toView(await getOwnSite(ctx, id));
  },
});

/** Integration status cards. Connect flows: M03.5 (Google) and M03.6 (WordPress). */
export const integrations = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    await getOwnSite(ctx, siteId);
    const rows = await ctx.db
      .query("integrations")
      .withIndex("by_site_kind", (q) => q.eq("siteId", siteId))
      .collect();
    return rows.map((r) => ({
      id: r._id,
      kind: r.kind,
      status: r.status,
      lastCheckedAt: r.lastCheckedAt ?? null,
      lastError: r.lastError ?? null,
    }));
  },
});

async function scheduleUrlCheck(ctx: MutationCtx, siteId: Id<"sites">) {
  await ctx.scheduler.runAfter(0, internal.sites.actions.validateUrl, { siteId });
}

export const create = orgMutation({
  args: {
    url: v.string(),
    cadence: v.optional(cadenceValidator),
    timezone: v.string(),
    locale: v.object({ language: v.string(), countryCode: v.string() }),
  },
  handler: async (ctx, args): Promise<Id<"sites">> => {
    requireRole(ctx, "owner");
    const parsed = parseSiteUrl(args.url);
    if (typeof parsed === "string") throw appError("INVALID_ARGUMENT", parsed);
    const locale = parseLocale(args.locale);
    if (typeof locale === "string") throw appError("INVALID_ARGUMENT", locale);
    const tzError = validateTimezone(args.timezone);
    if (tzError) throw appError("INVALID_ARGUMENT", tzError);
    const cadence = normaliseCadence(args.cadence ?? DEFAULT_CADENCE);
    const cadenceError = validateCadence(cadence);
    if (cadenceError) throw appError("INVALID_ARGUMENT", cadenceError);

    const orgId = ctx.org._id;
    const dup = await ctx.db
      .query("sites")
      .withIndex("by_org_domain", (q) => q.eq("orgId", orgId).eq("domain", parsed.domain))
      .first();
    if (dup) throw appError("INVALID_ARGUMENT", `${parsed.domain} is already in this workspace`);

    const max = await getSetting(ctx, "sites.maxPerOrg", { orgId, plan: ctx.org.plan });
    const existing = await ctx.db
      .query("sites")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .take(max);
    if (existing.length >= max) throw appError("QUOTA_EXCEEDED", `Your plan allows ${max} website${max === 1 ? "" : "s"}`);

    // Another live org has this domain: allowed only after staff review (M03 acceptance).
    let claimedElsewhere = false;
    for (const other of await ctx.db
      .query("sites")
      .withIndex("by_domain", (q) => q.eq("domain", parsed.domain))
      .take(20)) {
      const org = await ctx.db.get(other.orgId);
      if (org && org.deletedAt === undefined && other.review?.status !== "rejected") {
        claimedElsewhere = true;
        break;
      }
    }

    const now = Date.now();
    const site = {
      orgId,
      domain: parsed.domain,
      status: "onboarding" as const,
      cadence,
      timezone: args.timezone,
      locale,
      approvalPolicy: "every_post" as const,
      publishMode: "draft_first" as const,
      urlCheck: { status: "pending" as const },
      review: claimedElsewhere ? { status: "pending" as const, reason: "Domain already added by another organization" } : undefined,
      createdBy: ctx.user._id,
      createdAt: now,
      updatedAt: now,
    };
    const siteId = await ctx.db.insert("sites", site);
    await ctx.db.insert("brandKits", {
      orgId,
      siteId,
      colors: [],
      imageStyle: "photo",
      bannedWords: [],
      bannedClaims: [],
      requiredDisclaimers: [],
      mediaLibrary: [],
      updatedAt: now,
    });
    await scheduleUrlCheck(ctx, siteId);
    await audit(ctx, "site.created", "sites", siteId, undefined, { domain: site.domain, cadence, timezone: site.timezone, locale, flaggedForReview: claimedElsewhere });
    return siteId;
  },
});

/**
 * Start reading the site (M04 siteIngestion). Owner only. Needs a passed URL check and no open
 * domain review; allowed from `onboarding`, and from `ingest_failed` to retry.
 */
export const startIngestion = orgMutation({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }): Promise<Id<"crawlRuns">> => {
    requireRole(ctx, "owner");
    const site = await getOwnSite(ctx, siteId);
    if (site.status !== "onboarding" && site.status !== "ingest_failed") {
      throw appError("INVALID_TRANSITION", "Reading has already happened for this site");
    }
    if (site.urlCheck.status !== "ok") throw appError("INVALID_TRANSITION", "The website check hasn't passed yet");
    if (site.review && site.review.status !== "approved") throw appError("INVALID_TRANSITION", "This domain is waiting for our team's review");
    const crawlRunId = await startSiteIngestion(ctx, site, { mode: "initial", startedBy: ctx.user._id });
    await audit(ctx, "site.ingestion_started", "sites", siteId, { status: site.status }, { status: "ingesting", crawlRunId });
    return crawlRunId;
  },
});

/** Run the URL check again (e.g. after fixing DNS). */
export const recheckUrl = orgMutation({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const site = await getOwnSite(ctx, siteId);
    // A check in the last 20 s is still running or fresh: don't stack them.
    if (site.urlCheck.status === "pending" && Date.now() - site.updatedAt < 20_000) return;
    await ctx.db.patch(siteId, { urlCheck: { status: "pending" }, updatedAt: Date.now() });
    await scheduleUrlCheck(ctx, siteId);
  },
});

export const update = orgMutation({
  args: {
    siteId: v.id("sites"),
    cadence: v.optional(cadenceValidator),
    timezone: v.optional(v.string()),
    locale: v.optional(v.object({ language: v.string(), countryCode: v.string() })),
    approvalPolicy: v.optional(approvalPolicyValidator),
    autoApproveDays: v.optional(v.number()),
    publishMode: v.optional(publishModeValidator),
  },
  handler: async (ctx, { siteId, ...args }) => {
    requireRole(ctx, "owner");
    const site = await getOwnSite(ctx, siteId);
    const patch: Partial<Doc<"sites">> = {};

    if (args.cadence) {
      const cadence = normaliseCadence(args.cadence);
      const err = validateCadence(cadence);
      if (err) throw appError("INVALID_ARGUMENT", err);
      patch.cadence = cadence;
    }
    if (args.timezone !== undefined) {
      const err = validateTimezone(args.timezone);
      if (err) throw appError("INVALID_ARGUMENT", err);
      patch.timezone = args.timezone;
    }
    if (args.locale) {
      const locale = parseLocale(args.locale);
      if (typeof locale === "string") throw appError("INVALID_ARGUMENT", locale);
      patch.locale = locale;
    }
    if (args.publishMode) patch.publishMode = args.publishMode;

    const policy = args.approvalPolicy ?? site.approvalPolicy;
    if (policy === "auto_after_days") {
      const days = args.autoApproveDays ?? site.autoApproveDays;
      if (days === undefined || !Number.isInteger(days) || days < 1 || days > 30) {
        throw appError("INVALID_ARGUMENT", "Auto-approve after 1–30 days");
      }
      patch.autoApproveDays = days;
    } else if (args.autoApproveDays !== undefined) {
      throw appError("INVALID_ARGUMENT", "autoApproveDays only applies to the auto_after_days policy");
    } else if (site.autoApproveDays !== undefined) {
      patch.autoApproveDays = undefined;
    }
    if (args.approvalPolicy) patch.approvalPolicy = args.approvalPolicy;

    const changed = (Object.keys(patch) as Array<keyof typeof patch>).filter(
      (k) => JSON.stringify(patch[k]) !== JSON.stringify(site[k]),
    );
    if (changed.length === 0) return;
    await ctx.db.patch(siteId, { ...patch, updatedAt: Date.now() });
    // New publishing days, hour or timezone: re-lay the open slots (M08.1).
    if (changed.includes("cadence") || changed.includes("timezone")) await ensureSlots(ctx, { ...site, ...patch });
    await audit(
      ctx,
      "site.updated",
      "sites",
      siteId,
      Object.fromEntries(changed.map((k) => [k, site[k] ?? null])),
      Object.fromEntries(changed.map((k) => [k, patch[k] ?? null])),
    );
  },
});
