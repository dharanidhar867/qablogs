import type { Id } from "../_generated/dataModel";

/**
 * Filter keys for the brain's vector indexes.
 *
 * Convex vector-search filters only support `eq` and `or`, so two fields can't be ANDed. Filtering
 * on `siteId` and, separately, `pageType` would OR them and return other tenants' rows. Instead each
 * row stores keys that already combine the site, the embedding model and (for chunks) the page type,
 * and a search filters on exactly one of those keys:
 *
 * - `vectorKey`      = "<siteId>|<model>"             every chunk of the site for that model
 * - `vectorTypeKey`  = "<siteId>|<model>|<pageType>"  OR-ed per requested page type
 *
 * Putting the model in the key also lets a re-embed (M06.10) write new rows beside the old ones;
 * searches keep using the old model until the site's active model is switched.
 */

const SEP = "|";

export function vectorKey(siteId: Id<"sites">, model: string): string {
  return [siteId, model].join(SEP);
}

export function vectorTypeKey(siteId: Id<"sites">, model: string, pageType: string): string {
  return [siteId, model, pageType].join(SEP);
}
