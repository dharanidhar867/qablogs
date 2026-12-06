import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { appError } from "../../lib/errors";
import { orgQuery, staffQuery } from "../../lib/functions";
import { fanOutKey } from "../../ops/fanout";
import { runForEntity } from "../../ops/runs";
import { getOwnSite } from "../../sites/access";
import { sourceStatusValidator } from "../schema";
import { latestCrawlRun } from "./start";

/**
 * M04.11 read side: live run status for the portal, and the source browser (portal and staff).
 */

const STAGE_LABEL: Record<string, string> = {
  queued: "Starting",
  preflight: "Checking your site",
  discovery: "Finding your pages",
  classify: "Sorting pages",
  selection: "Choosing pages to read",
  fetching: "Reading pages",
  finishing: "Wrapping up",
  done: "Done",
};

async function runStatusFor(ctx: QueryCtx, site: Doc<"sites">) {
  const run = await latestCrawlRun(ctx, site._id);
  if (!run) return null;
  const wf = await runForEntity(ctx, "crawlRuns", run._id);
  const fan = run.workflowId
    ? await ctx.db
        .query("fanOuts")
        .withIndex("by_key", (q) => q.eq("key", fanOutKey(run.workflowId!, "fetch")))
        .unique()
    : null;
  return {
    crawlRunId: run._id,
    mode: run.mode,
    status: run.status,
    stage: wf?.stage ?? "queued",
    stageLabel: STAGE_LABEL[wf?.stage ?? "queued"] ?? wf?.stage ?? "",
    progress: run.status === "completed" ? 100 : (wf?.progress ?? 0),
    stats: run.stats,
    pagesDone: fan ? fan.total - fan.pending : null,
    pagesTotal: fan?.total ?? null,
    discoveryMethods: run.discoveryMethods ?? [],
    lastError: run.lastError ?? null,
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? null,
  };
}

/** Live progress of the site's latest reading run (portal). */
export const runStatus = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => await runStatusFor(ctx, await getOwnSite(ctx, siteId)),
});

function sourceRow(s: Doc<"sources">) {
  return {
    id: s._id,
    url: s.url ?? null,
    title: s.title ?? s.discoveredTitle ?? null,
    pageType: s.pageType,
    pageTypeBy: s.pageTypeBy ?? null,
    status: s.status,
    skipReason: s.skipReason ?? null,
    fetchTier: s.fetchTier ?? null,
    httpStatus: s.httpStatus ?? null,
    wordCount: s.wordCount ?? null,
    discoveredVia: s.discoveredVia ?? null,
    qualityReasons: s.quality?.reasons ?? [],
    lastError: s.lastError ?? null,
    fetchedAt: s.fetchedAt ?? null,
  };
}

const listArgs = {
  siteId: v.id("sites"),
  /** A status, or "read": the pages we have the content of, before or after the brain processed them. */
  status: v.optional(v.union(sourceStatusValidator, v.literal("read"))),
  pageType: v.optional(v.string()),
  paginationOpts: paginationOptsValidator,
};

async function listSources(
  ctx: QueryCtx,
  siteId: Doc<"sites">["_id"],
  args: { status?: Doc<"sources">["status"] | "read"; pageType?: string; paginationOpts: { numItems: number; cursor: string | null } },
) {
  const numItems = Math.min(args.paginationOpts.numItems, 100);
  const opts = { ...args.paginationOpts, numItems };
  const { status, pageType } = args;
  const q =
    status === "read"
      ? // Two statuses can't share one index range: walk the site in URL order and keep both.
        ctx.db
          .query("sources")
          .withIndex("by_site_url", (i) => i.eq("siteId", siteId))
          .filter((f) => f.or(f.eq(f.field("status"), "fetched"), f.eq(f.field("status"), "processed")))
      : status
        ? ctx.db.query("sources").withIndex("by_site_status", (i) => i.eq("siteId", siteId).eq("status", status))
        : pageType
          ? ctx.db.query("sources").withIndex("by_site_type", (i) => i.eq("siteId", siteId).eq("pageType", pageType))
          : ctx.db.query("sources").withIndex("by_site_url", (i) => i.eq("siteId", siteId));
  const page = await q.paginate(opts);
  const rows = status && pageType ? page.page.filter((s) => s.pageType === pageType) : page.page;
  return { ...page, page: rows.map(sourceRow) };
}

/** The site's pages and documents, filterable by status or page type (portal). */
export const sources = orgQuery({
  args: listArgs,
  handler: async (ctx, { siteId, ...args }) => {
    await getOwnSite(ctx, siteId);
    return await listSources(ctx, siteId, args);
  },
});

/** A short-lived URL of a source's stored Markdown (portal). */
export const markdownUrl = orgQuery({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const s = await ctx.db.get(sourceId);
    if (!s) throw appError("NOT_FOUND", "Not found");
    await getOwnSite(ctx, s.siteId);
    return s.markdownStorageId ? await ctx.storage.getUrl(s.markdownStorageId) : null;
  },
});

// ---------------------------------------------------------------- staff (admin source browser)

/** Staff see a site of an org they may access (`orgId` arg), admins any site. */
async function staffSite(ctx: QueryCtx & { org: Doc<"organizations"> | null; staffRole: string }, siteId: Doc<"sites">["_id"]) {
  const site = await ctx.db.get(siteId);
  if (!site) throw appError("NOT_FOUND", "Site not found");
  if (ctx.org ? site.orgId !== ctx.org._id : ctx.staffRole !== "admin") throw appError("FORBIDDEN", "Not assigned to this organization");
  return site;
}

export const staffRunStatus = staffQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => await runStatusFor(ctx, await staffSite(ctx, siteId)),
});

export const staffSources = staffQuery({
  args: listArgs,
  handler: async (ctx, { siteId, ...args }) => {
    await staffSite(ctx, siteId);
    return await listSources(ctx, siteId, args);
  },
});

export const staffMarkdownUrl = staffQuery({
  args: { sourceId: v.id("sources") },
  handler: async (ctx, { sourceId }) => {
    const s = await ctx.db.get(sourceId);
    if (!s) throw appError("NOT_FOUND", "Not found");
    await staffSite(ctx, s.siteId);
    return s.markdownStorageId ? await ctx.storage.getUrl(s.markdownStorageId) : null;
  },
});
