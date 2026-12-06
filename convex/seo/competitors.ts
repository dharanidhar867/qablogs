import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { MAX_ACTIVE_COMPETITORS } from "../competitors/public";
import { appError } from "../lib/errors";
import { getSetting } from "../lib/settings";
import { addToRun } from "./internal";
import { brandOf } from "./seeds";

/**
 * M07.10 competitor derivation (architecture §6.4), stage `competitors`, after scoring. No API
 * calls: it counts the domains in the shortlisted keywords' saved top 10s (`siteKeywords.serpUrls`).
 *
 * Only for sites whose owner named no active competitor ("if the client gives no competitors").
 * A domain qualifies when it ranks for ≥ `seo.competitorMinKeywords` (3) of the run's shortlisted
 * keywords and is not the site itself, a government or education site, or on
 * `seo.directoryBlocklist` (directories, marketplaces, social and media). Most keywords first (then
 * their total volume), added as `derived` until the site has `seo.derivedCompetitors` (5) active
 * derived ones, within the M03 limit of 20 active. A domain the site already has in any state is
 * never added again, so one the owner removed (deactivated) stays removed, and earlier derived ones
 * stay until the owner removes them. The next run's seeds use them.
 *
 * Stats: `competitorsDerived` (added), `competitorsSkipped` (1 when the owner named competitors).
 */

const GOV_EDU = /(^|\.)(gov|edu|ac|mil|nic)(\.[a-z]{2,3})?$/;

/** Blocklist entries: a domain ("wikipedia.org", also matching its subdomains) or a brand ("amazon", any TLD). */
export function parseBlocklist(list: string): { domains: string[]; brands: Set<string> } {
  const entries = list.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return { domains: entries.filter((e) => e.includes(".")), brands: new Set(entries.filter((e) => !e.includes("."))) };
}

export function isExcludedDomain(host: string, own: string, blocklist: ReturnType<typeof parseBlocklist>): boolean {
  const ownHost = own.toLowerCase().replace(/^www\./, "");
  if (host === ownHost || host.endsWith(`.${ownHost}`)) return true;
  if (GOV_EDU.test(host)) return true;
  if (blocklist.domains.some((d) => host === d || host.endsWith(`.${d}`))) return true;
  return blocklist.brands.has(brandOf(host));
}

/** Domains by how many keywords' top 10s they appear in (once per keyword), then total volume. */
export function rankDomains(rows: Array<{ volume?: number; serpUrls?: string[] }>): Array<{ domain: string; keywords: number; volume: number }> {
  const by = new Map<string, { domain: string; keywords: number; volume: number }>();
  for (const r of rows) {
    const hosts = new Set((r.serpUrls ?? []).map((u) => u.split("/")[0]).filter(Boolean));
    for (const domain of hosts) {
      const d = by.get(domain) ?? { domain, keywords: 0, volume: 0 };
      d.keywords++;
      d.volume += r.volume ?? 0;
      by.set(domain, d);
    }
  }
  return [...by.values()].sort((a, b) => b.keywords - a.keywords || b.volume - a.volume || a.domain.localeCompare(b.domain));
}

export const derive = internalMutation({
  args: { seoRunId: v.id("seoRuns") },
  handler: async (ctx, { seoRunId }): Promise<{ added: string[] }> => {
    const run = await ctx.db.get(seoRunId);
    if (!run) throw appError("NOT_FOUND", "Search run not found");
    const site = await ctx.db.get(run.siteId);
    if (!site) throw appError("NOT_FOUND", "Site not found");
    const scope = { siteId: site._id, orgId: site.orgId };

    const existing = await ctx.db
      .query("competitors")
      .withIndex("by_site_domain", (q) => q.eq("siteId", site._id))
      .take(500);
    if (existing.some((c) => c.active && c.source === "owner")) {
      await addToRun(ctx, seoRunId, "competitors", { competitorsSkipped: 1, competitorsDerived: 0 });
      return { added: [] };
    }

    const minKeywords = await getSetting(ctx, "seo.competitorMinKeywords", scope);
    const wanted = await getSetting(ctx, "seo.derivedCompetitors", scope);
    const blocklist = parseBlocklist(await getSetting(ctx, "seo.directoryBlocklist", scope));
    const known = new Set(existing.map((c) => c.domain));
    const activeDerived = existing.filter((c) => c.active && c.source === "derived").length;
    const room = Math.max(0, Math.min(wanted - activeDerived, MAX_ACTIVE_COMPETITORS - existing.filter((c) => c.active).length));

    const rows = (await ctx.db.query("siteKeywords").withIndex("by_run", (q) => q.eq("runId", seoRunId)).collect()).filter(
      (r) => !r.excluded && r.serpUrls && r.serpUrls.length > 0,
    );
    const picks = rankDomains(rows)
      .filter((d) => d.keywords >= minKeywords && !known.has(d.domain) && !isExcludedDomain(d.domain, site.domain, blocklist))
      .slice(0, room);

    const now = Date.now();
    for (const p of picks) {
      await ctx.db.insert("competitors", { orgId: site.orgId, siteId: site._id, domain: p.domain, source: "derived", active: true, createdAt: now });
    }
    await addToRun(ctx, seoRunId, "competitors", { competitorsDerived: picks.length });
    return { added: picks.map((p) => p.domain) };
  },
});
