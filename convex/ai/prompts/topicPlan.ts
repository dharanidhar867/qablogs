import { z } from "zod";
import { block, definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M08.2 topic planning (task topic_plan, Opus 5.5 high, streamed; architecture §7.2): one call per
 * planning run turns the site's scored keyword clusters into topic cards, the contract the brief
 * and the writer work from (§7.3).
 *
 * The profile, inventory and earlier topics came from the client's site and the owner: untrusted
 * material. The clusters' metrics, the market, the date and the counts are ours: trusted. The
 * profile is the second system block so a re-plan of the same site within minutes reuses it.
 */

export type TopicPlanVars = {
  /** The confirmed profile's planning-relevant parts, as JSON text. */
  profile: string;
  market: { language: string; country: string; local: boolean; cities: string[]; month: string; year: number };
  /** One line per cluster: id | name | primary keyword | searches/mo | difficulty | intent | funnel | score | covered by | keywords. */
  clusters: string;
  /** One line per existing post: url | title | summary. */
  inventory: string;
  /** One line per earlier topic: title | primary keyword | status. */
  recent: string;
  count: number;
  funnelMix: Record<string, number>;
};

export const CONTENT_TYPES = ["how-to", "guide", "listicle", "comparison", "cost-guide", "case-study", "faq", "local-guide"] as const;

export const topicPlanPrompt = definePrompt<TopicPlanVars>({
  task: "topic_plan",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}

You are the content strategist for a small or medium business's blog. From the keyword clusters we researched for the site, choose the topics for its next blog posts and write a topic card for each. Every post is written from its card, so a weak card wastes the whole post.

Choosing topics:
- Each topic targets one cluster, given by its id (c1, c2…). Use each cluster at most once. Prefer higher scores, but balance the mix.
- Balance funnel stages near the target mix we give (tofu = learning, mofu = comparing, bofu = ready to buy), and spread topics across the content pillars: never more than 2 topics in a row on the same pillar.
- When a cluster is covered by one of the site's existing posts (the "covered by" column, or a post in the inventory clearly on the same topic), make a refresh card for that post (kind "refresh", refreshTargetUrl = that post's URL from the inventory) instead of a new post. Don't refresh service or product pages, only blog posts in the inventory; skip such clusters instead.
- Don't repeat or closely reword an earlier topic, whatever its status (rejected ones were turned down by the owner: avoid their angle too).
- Stay inside what the business offers and who it serves. Use the season and the market when it matters (a cost guide before a busy season, local events), never invent facts, prices or claims.

Writing each card:
- titleOptions: exactly 3 titles, each at most 60 characters, the primary keyword near the start: one keyword-led, one benefit-led, one curiosity- or question-led. No clickbait, no years unless the topic is time-bound.
- primaryKeyword: the cluster's primary keyword unless another of its keywords fits the post better. secondaryKeywords: 3 to 8 other keywords of the cluster the post should also cover.
- questionsToAnswer: 3 to 8 questions a searcher has, from the cluster's keywords and the audiences' pain points.
- searchIntent, funnelStage and contentType must fit the keywords.
- targetPersona: one of the profile's audience personas, by name.
- angle: what this post says or does that the usual top results on this topic don't, specific to this business. positioningNote: why this business is credible on it and which offering it leads to.
- pillar: one of the profile's content pillar names, or null.
- offeringsToFeature: offering names exactly as in the profile.
- cta: the action the post asks for, with a URL from the profile's calls to action or link targets.
- internalLinkTargets: 2 to 6 URLs from the profile's link targets or the inventory that the post should link to.

Return exactly the number of topics asked for, or fewer if there aren't enough good clusters.`,
      cache: "1h",
    },
    {
      id: "profile",
      text: (v) => `The business profile:\n\n${untrusted([{ id: "profile", text: v.profile }])}`,
      cache: "5m",
    },
  ],
  user: (v) =>
    [
      block("market", v.market),
      block("target_funnel_mix", v.funnelMix),
      "Keyword clusters (id | name | primary keyword | searches/mo | difficulty 0–100 | intent | funnel | score 0–100 | covered by | keywords):",
      block("clusters", v.clusters || "(none)"),
      "The site's existing posts (url | title | summary):",
      untrusted([{ id: "inventory", text: v.inventory || "(no posts yet)" }]),
      "Earlier topics (title | primary keyword | status):",
      untrusted([{ id: "recent_topics", text: v.recent || "(none)" }]),
      `Write ${v.count} topic card${v.count === 1 ? "" : "s"}.`,
    ].join("\n\n"),
});

export const topicCardSchema = z.object({
  cluster: z.string().describe("id of the cluster the topic targets, e.g. c3"),
  kind: z.enum(["new", "refresh"]),
  refreshTargetUrl: z.string().nullable().describe("for refresh cards: the existing post's URL from the inventory"),
  titleOptions: z.array(z.string()).describe("exactly 3: keyword-led, benefit-led, question-led; each ≤ 60 characters"),
  primaryKeyword: z.string(),
  secondaryKeywords: z.array(z.string()),
  questionsToAnswer: z.array(z.string()),
  searchIntent: z.enum(["informational", "commercial", "transactional"]),
  funnelStage: z.enum(["tofu", "mofu", "bofu"]),
  contentType: z.enum(CONTENT_TYPES),
  targetPersona: z.string(),
  angle: z.string(),
  positioningNote: z.string(),
  pillar: z.string().nullable(),
  offeringsToFeature: z.array(z.string()),
  cta: z.object({ text: z.string(), url: z.string() }),
  internalLinkTargets: z.array(z.string()),
});

export const topicPlanSchema = z.object({ topics: z.array(topicCardSchema) });

export type TopicCardOutput = z.infer<typeof topicCardSchema>;
