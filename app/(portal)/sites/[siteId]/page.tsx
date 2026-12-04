import { Suspense } from "react";
import { SiteDetail } from "@/components/sites/SiteDetail";

/** Site page: URL check, setup checklist, settings, brand kit, competitors, integrations (M03.2). */
export default function SitePage() {
  // The route param is request data: read it inside Suspense (Cache Components).
  return (
    <Suspense fallback={<p className="text-sm text-zinc-600">Loading…</p>}>
      <SiteDetail />
    </Suspense>
  );
}
