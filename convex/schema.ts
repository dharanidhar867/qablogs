import { defineSchema } from "convex/server";
import { aiTables } from "./ai/schema";
import { brainTables } from "./brain/schema";
import { coreTables } from "./core/schema";
import { ingestionTables } from "./ingestion/schema";
import { opsTables } from "./ops/schema";
import { planningTables } from "./planning/schema";
import { seoTables } from "./seo/schema";
import { siteTables } from "./sites/schema";

// Each module owns a `<module>/schema.ts` exporting its tables; compose them here.
export default defineSchema({
  ...coreTables,
  ...aiTables,
  ...opsTables,
  ...siteTables,
  ...ingestionTables,
  ...brainTables,
  ...seoTables,
  ...planningTables,
});
