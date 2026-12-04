import { z } from "zod";
import { PAGE_TYPES } from "../../ingestion/web/classify";
import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M04.4: classify website URLs the regex rules couldn't place. One call handles up to 200 URLs
 * (path + title from the sitemap/feed/API). Titles come from the client's site: untrusted.
 */

const TYPE_GUIDE = `Page types:
- home: the site's front page
- about: about the business, its story, mission
- service: a service the business offers (one service or the services overview)
- product: a single product
- category: a product category or collection listing
- location: a branch, city or service-area page
- blog_post: one article, news item or guide
- blog_index: a list of articles
- case_study: a project, portfolio item or success story
- testimonial: reviews or testimonials
- pricing: prices, plans or packages
- faq: frequently asked questions
- contact: contact details, booking or enquiry
- team: staff, people, leadership
- legal: privacy, terms, cookies, policies
- tag_archive: tag, author, date or blog-category listings
- pagination: page 2, 3, … of a listing
- utility: cart, login, account, search, checkout, thank-you pages
- other: none of the above`;

export type UrlClassifyVars = { items: Array<{ i: number; path: string; title: string | null }> };

export const urlClassifyPrompt = definePrompt<UrlClassifyVars>({
  task: "url_classify",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou classify pages of one small-business website by their URL path and title, so the most useful ` +
        `pages about the business are read first. Return one entry per input item, with its "i" unchanged and exactly one type.\n\n` +
        `${TYPE_GUIDE}\n\nIf unsure between a business page and "other", prefer the business page type.`,
      cache: "5m",
    },
  ],
  user: ({ items }) =>
    `Classify these ${items.length} pages.\n\n` +
    untrusted(items.map((x) => ({ id: String(x.i), text: `path: ${x.path}\ntitle: ${x.title ?? "(none)"}` }))),
});

export const urlClassifySchema = z.object({
  items: z.array(z.object({ i: z.number().int(), type: z.enum(PAGE_TYPES) })),
});
