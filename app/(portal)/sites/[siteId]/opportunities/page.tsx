import { Suspense } from "react";
import { OpportunitiesView } from "@/components/seo/Opportunities";

/** "Opportunities": the site's scored keyword clusters, best first, with their keywords (M07.11). */
export default function OpportunitiesPage() {
  // The route param is request data: read it inside Suspense (Cache Components).
  return (
    <Suspense fallback={<p className="text-sm text-zinc-600">Loading…</p>}>
      <OpportunitiesView />
    </Suspense>
  );
}
