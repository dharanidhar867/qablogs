import { z } from "zod";
import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M06.4 page/document summary (task page_summary). Summaries feed profile synthesis (M06.6), so
 * they keep the specifics (offerings, prices, places, people) rather than describing the page.
 * The text comes from the client's site or files: untrusted.
 */

export type SourceSummaryVars = {
  /** "service page https://abc.example/implants" or "document price-list.pdf" */
  label: string;
  title: string;
  text: string;
  truncated: boolean;
};

export const sourceSummaryPrompt = definePrompt<SourceSummaryVars>({
  task: "page_summary",
  version: "v2",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou summarise one page or document of a business for an analyst who will build a profile ` +
        "of that business. Write 2–5 plain sentences that keep the specifics: what is offered, to whom, where, at what " +
        "price or terms, and any credentials, guarantees or numbers. Report what the text says; don't evaluate it or add " +
        "anything. Then list the named entities that matter for the business: its offerings, products, brands, places, " +
        "team members and certifications (short names, at most 20, no generic words).",
      cache: "1h",
    },
  ],
  user: ({ label, title, text, truncated }) =>
    `Summarise this ${label}${title ? ` titled "${title}"` : ""}.${truncated ? " (Only the first part is shown.)" : ""}\n\n` +
    untrusted([{ id: "source", text }]),
});

export const sourceSummarySchema = z.object({
  summary: z.string(),
  entities: z.array(z.string()),
});
