import { z } from "zod";
import { block, definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M07.8 cluster naming (task cluster_name, Haiku 5.5 low; architecture §6.3 step 6): for each
 * numbered keyword cluster, a short topic name and its primary keyword (the one a post would
 * target). Keyword-only clusters (one keyword) never come here: their name is the keyword.
 *
 * The keywords come from DataForSEO and competitors: untrusted material.
 */

export type ClusterNameVars = {
  market: { language: string; country: string };
  /** Each cluster's keywords, highest volume first, with monthly volume and intent. */
  clusters: Array<Array<{ keyword: string; volume: number; intent: string | null }>>;
};

export const clusterNamePrompt = definePrompt<ClusterNameVars>({
  task: "cluster_name",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}

You name groups of Google search keywords. Each numbered cluster is a set of searches Google answers with the same pages, so one blog post can target all of them. For each cluster return:

- name: the topic in 2–6 plain words, in the market's language, the way a content planner would write it ("Dental implant cost", "Invisalign vs braces"). Not a headline, no brand names unless every keyword has one, no quotes.
- primary: the keyword the post should target, copied exactly from that cluster's list. Prefer the highest-volume keyword whose wording fits the cluster's main intent; skip awkward or misspelled variants.

Return every cluster number exactly once.`,
      cache: "1h",
    },
  ],
  user: (v) =>
    [
      block("market", v.market),
      "Clusters (keyword · monthly searches · intent):",
      untrusted([
        {
          id: "clusters",
          text: v.clusters
            .map((c, i) => `${i + 1}.\n${c.map((k) => `   - ${k.keyword} · ${k.volume} · ${k.intent ?? "unknown"}`).join("\n")}`)
            .join("\n"),
        },
      ]),
      `Name all ${v.clusters.length} clusters.`,
    ].join("\n\n"),
});

export const clusterNameSchema = z.object({
  clusters: z.array(
    z.object({
      n: z.number().int().describe("the cluster's number"),
      name: z.string(),
      primary: z.string().describe("one keyword from the cluster, copied exactly"),
    }),
  ),
});
