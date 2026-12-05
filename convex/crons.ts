import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

/**
 * M02.4 schedule. Modules add their crons here as they land; each `*All` job fans out one job
 * per site with `spreadOverWindow` (ops/spread.ts). Production starts and publishes are not
 * crons: they're scheduled per slot with runAt (M02.5, with Topic Planning).
 *
 * Planned (spec), added by their modules:
 *   daily   02:00  gsc sync              internal.seo.gsc.syncAll                    (M07/M17)
 *   daily   03:00  backlog check         internal.planning.backlog.checkAll          (M08)
 *   weekly  Mon 04:00  gsc opportunities internal.analytics.opportunities.runAll    (M17)
 *   monthly 1st 05:00  search intel      internal.seo.run.startAll                   (M07)
 *   monthly 1st 08:00  reports           internal.analytics.reports.generateAll      (M17)
 *   daily   06:00  integration health    internal.integrations.health.checkAll       (M03.7)
 * The spec's "batch poller" is gone with M01.7 (no batch API).
 */
const crons = cronJobs();

crons.hourly("stuck sweeper", { minuteUTC: 30 }, internal.ops.stuck.sweep, {});
crons.daily("workflow cleanup", { hourUTC: 7, minuteUTC: 15 }, internal.ops.stuck.cleanupFinished, {});
crons.daily("raw html retention", { hourUTC: 7, minuteUTC: 45 }, internal.ingestion.web.internal.cleanupRawHtml, {});
crons.weekly("sitemap refresh", { dayOfWeek: "sunday", hourUTC: 1, minuteUTC: 0 }, internal.ingestion.web.refresh.startAll, {});

export default crons;
