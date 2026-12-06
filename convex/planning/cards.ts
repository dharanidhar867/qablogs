import type { Id } from "../_generated/dataModel";
import type { TopicCardOutput } from "../ai/prompts/topicPlan";

/**
 * M08.2 pure checks on the planner's cards. The model only refers to what it was shown; anything
 * that doesn't resolve is dropped (with a reason) or replaced by a safe value:
 *
 *   cluster            must be one of the clusters shown, once per run          else dropped
 *   refreshTargetUrl   refresh cards: a post in the inventory or the cluster's covering page
 *                                                                             else dropped
 *   titles             trimmed; chosen = the first ≤ 60 characters, else the shortest
 *   offerings, pillar  matched to the profile's names (case-insensitive)       else removed / null
 *   link targets       profile link targets or inventory URLs, ≤ 6            others removed
 *   cta                URL from the profile's CTAs, link targets or inventory  else the primary CTA, else the homepage
 *   keywords           secondary ≤ 8, questions ≤ 8, deduplicated
 *
 * Scores come from the cluster. Tier is "standard" until the tier guard (M08.3) sets it.
 */

export const MAX_TITLE = 60;

export type PlanCluster = {
  ref: string;
  clusterId: Id<"clusters">;
  primaryKeyword: string;
  score: number;
  relevance: number;
  kd: number;
  volume: number;
  coveredByUrl: string | null;
};

export type PlanContext = {
  clusters: PlanCluster[];
  inventoryUrls: string[];
  linkTargetUrls: string[];
  ctas: Array<{ text: string; url: string | null }>;
  offerings: string[];
  pillars: string[];
  homepage: string;
  /** Most cards kept. */
  count: number;
};

export type PlannedTopic = {
  clusterId: Id<"clusters">;
  kind: "new" | "refresh";
  refreshTargetUrl?: string;
  titleOptions: string[];
  chosenTitle: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  questionsToAnswer: string[];
  searchIntent: string;
  funnelStage: string;
  contentType: string;
  targetPersona: string;
  angle: string;
  positioningNote: string;
  pillar?: string;
  offeringsToFeature: string[];
  cta: { text: string; url: string };
  internalLinkTargets: string[];
  tier: "standard";
  tierReasons: string[];
  evidenceHints: string[];
  scores: { opportunity: number; relevance: number; kd: number; volume: number };
  source: "keyword_research";
};

export type Rejected = { title: string; reason: string };

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const key = (s: string) => clean(s).toLowerCase();
/** URLs compare without the fragment, a trailing slash or letter case of the host. */
export function urlKey(u: string): string {
  try {
    const x = new URL(clean(u));
    return `${x.protocol}//${x.host.toLowerCase().replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}${x.search}`;
  } catch {
    return key(u).replace(/\/+$/, "");
  }
}

function uniq(list: string[], max: number, exclude: string[] = []): string[] {
  const seen = new Set(exclude.map(key));
  const out: string[] = [];
  for (const raw of list) {
    const s = clean(raw);
    if (!s || seen.has(key(s))) continue;
    seen.add(key(s));
    out.push(s);
    if (out.length === max) break;
  }
  return out;
}

export function chooseTitle(options: string[]): string | null {
  if (!options.length) return null;
  return options.find((t) => t.length <= MAX_TITLE) ?? [...options].sort((a, b) => a.length - b.length)[0];
}

export function normaliseCards(cards: TopicCardOutput[], ctx: PlanContext): { topics: PlannedTopic[]; rejected: Rejected[] } {
  const clusters = new Map(ctx.clusters.map((c) => [key(c.ref), c]));
  const inventory = new Map(ctx.inventoryUrls.map((u) => [urlKey(u), u]));
  const linkable = new Map([...ctx.linkTargetUrls, ...ctx.inventoryUrls].map((u) => [urlKey(u), u]));
  const ctaUrls = new Map(
    [...ctx.ctas.flatMap((c) => (c.url ? [c.url] : [])), ...ctx.linkTargetUrls, ...ctx.inventoryUrls].map((u) => [urlKey(u), u]),
  );
  const offerings = new Map(ctx.offerings.map((o) => [key(o), o]));
  const pillars = new Map(ctx.pillars.map((p) => [key(p), p]));
  const fallbackCta = ctx.ctas.find((c) => c.url) as { text: string; url: string } | undefined;

  const used = new Set<string>();
  const topics: PlannedTopic[] = [];
  const rejected: Rejected[] = [];
  for (const card of cards) {
    const titleOptions = uniq(card.titleOptions, 3);
    const chosenTitle = chooseTitle(titleOptions);
    const label = chosenTitle ?? clean(card.primaryKeyword);
    const reject = (reason: string) => rejected.push({ title: label, reason });

    if (topics.length >= ctx.count) {
      reject("more topics than asked for");
      continue;
    }
    const cluster = clusters.get(key(card.cluster));
    if (!cluster) {
      reject(`unknown cluster ${card.cluster}`);
      continue;
    }
    if (used.has(cluster.ref)) {
      reject(`cluster ${cluster.ref} used twice`);
      continue;
    }
    if (!chosenTitle) {
      reject("no title");
      continue;
    }
    let refreshTargetUrl: string | undefined;
    if (card.kind === "refresh") {
      const k = card.refreshTargetUrl ? urlKey(card.refreshTargetUrl) : "";
      refreshTargetUrl = inventory.get(k) ?? (cluster.coveredByUrl && urlKey(cluster.coveredByUrl) === k ? cluster.coveredByUrl : undefined);
      if (!refreshTargetUrl) {
        reject(`refresh target not an existing post: ${card.refreshTargetUrl ?? "(none)"}`);
        continue;
      }
    }
    used.add(cluster.ref);

    const primaryKeyword = clean(card.primaryKeyword) || cluster.primaryKeyword;
    const ctaUrl = ctaUrls.get(urlKey(card.cta.url));
    const cta = ctaUrl
      ? { text: clean(card.cta.text) || fallbackCta?.text || "Contact us", url: ctaUrl }
      : fallbackCta
        ? { text: clean(fallbackCta.text), url: fallbackCta.url }
        : { text: clean(card.cta.text) || "Contact us", url: ctx.homepage };
    const pillar = card.pillar ? pillars.get(key(card.pillar)) : undefined;

    topics.push({
      clusterId: cluster.clusterId,
      kind: card.kind,
      ...(refreshTargetUrl ? { refreshTargetUrl } : {}),
      titleOptions,
      chosenTitle,
      primaryKeyword,
      secondaryKeywords: uniq(card.secondaryKeywords, 8, [primaryKeyword]),
      questionsToAnswer: uniq(card.questionsToAnswer, 8),
      searchIntent: card.searchIntent,
      funnelStage: card.funnelStage,
      contentType: card.contentType,
      targetPersona: clean(card.targetPersona),
      angle: clean(card.angle),
      positioningNote: clean(card.positioningNote),
      ...(pillar ? { pillar } : {}),
      offeringsToFeature: uniq(card.offeringsToFeature.map((o) => offerings.get(key(o)) ?? ""), 10),
      cta,
      internalLinkTargets: uniq(card.internalLinkTargets.map((u) => linkable.get(urlKey(u)) ?? ""), 6),
      tier: "standard",
      tierReasons: [],
      evidenceHints: [],
      scores: { opportunity: cluster.score, relevance: cluster.relevance, kd: cluster.kd, volume: cluster.volume },
      source: "keyword_research",
    });
  }
  return { topics, rejected };
}
