import { Suspense } from "react";
import { BusinessProfileView } from "@/components/brain/BusinessProfileView";

/** "Your business": review, edit and confirm the Business Profile; resolve conflicting facts (M06.7). */
export default function BusinessPage() {
  // The route param is request data: read it inside Suspense (Cache Components).
  return (
    <Suspense fallback={<p className="text-sm text-zinc-600">Loading…</p>}>
      <BusinessProfileView />
    </Suspense>
  );
}
