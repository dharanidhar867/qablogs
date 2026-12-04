import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M05.4: a spreadsheet table with more than 200 rows keeps its first 200 rows verbatim; this
 * summarises the rest (task page_summary). Rows come from the client's file: untrusted.
 */
export type SheetSummaryVars = { fileName: string; header: string; rows: string[]; totalRows: number };

export const sheetSummaryPrompt = definePrompt<SheetSummaryVars>({
  task: "page_summary",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou summarise the remaining rows of a business's spreadsheet table for a knowledge base. ` +
        "Write 3–10 short Markdown bullet points: what the rows contain, ranges of key numbers (prices, quantities, dates), " +
        "notable categories or items, and anything unusual. Only state what the rows show. Output only the bullets.",
    },
  ],
  user: ({ fileName, header, rows, totalRows }) =>
    `File "${fileName}". These are rows ${totalRows - rows.length + 1}–${totalRows} of a table with columns ${header}.\n\n` +
    untrusted([{ id: "rows", text: rows.join("\n") }]),
});
