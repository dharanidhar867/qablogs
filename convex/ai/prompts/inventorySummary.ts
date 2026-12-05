import { z } from "zod";
import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M06.8 content inventory (task inventory_summary): a 2-sentence summary and the primary topic of
 * each existing blog post, in batches. The inventory is used to avoid duplicate topics (M08) and to
 * find internal link targets (M11), so the topic is phrased the way a searcher would put it.
 *
 * Posts fetched with their body come with their page summary (M06.4); older posts are title-only
 * and must not get an invented summary (the caller also blanks it). Titles and text come from the
 * client's site: untrusted.
 */

export type InventorySummaryVars = {
  posts: Array<{ id: string; url: string; title: string; text: string | null }>;
};

export const inventorySummaryPrompt = definePrompt<InventorySummaryVars>({
  task: "inventory_summary",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou catalogue the existing blog posts of a business's website. For each post return:\n` +
        "- id: the post's id, unchanged.\n" +
        '- primaryTopic: the one subject the post is about, as a short search-style phrase of 2–6 words ' +
        '(e.g. "dental implant cost", "teeth whitening at home"). No brand names unless the post is about the brand.\n' +
        "- summary: exactly 2 plain sentences on what the post covers and for whom, using only the text given. " +
        'For a post marked "title only" there is no text: return an empty summary and take the topic from the title and URL.\n' +
        "Return every post, in the order given. Never invent details.",
      cache: "1h",
    },
  ],
  user: ({ posts }) =>
    `Catalogue these ${posts.length} blog posts.\n\n` +
    untrusted(
      posts.map((p) => ({
        id: p.id,
        source: p.url,
        text: `Title: ${p.title}\n\n${p.text ? p.text : "(title only)"}`,
      })),
    ),
});

export const inventorySummarySchema = z.object({
  posts: z.array(z.object({ id: z.string(), primaryTopic: z.string(), summary: z.string() })),
});
