import { Suspense } from "react";
import { AdminSiteDetail } from "@/components/sites/AdminSiteDetail";

/** Admin: one site's latest ingestion run and its sources (M04.11), keyword research and opportunities (M07.11). */
export default function AdminSitePage() {
  // The route param is request data: read it inside Suspense (Cache Components).
  return (
    <Suspense fallback={<p className="text-sm text-zinc-600">Loading…</p>}>
      <AdminSiteDetail />
    </Suspense>
  );
}
