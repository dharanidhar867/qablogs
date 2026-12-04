import { v } from "convex/values";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { reportProgress } from "../../ops/runs";
import { workflow } from "../../workflows";

/**
 * M05 documentIngestion: detect the real type → parse (text layer / Office / text), or split
 * the PDF and transcribe its parts with Claude in order → join → save Markdown.
 * Parts run as sequential steps (most documents are one part); each step retries on its own.
 * The M06 hand-off (processSource) becomes the last step when M06 lands; add it at the end only.
 */
export const documentIngestion = workflow
  .define({ args: { sourceId: v.id("sources") } })
  .handler(async (step, { sourceId }): Promise<{ result: string; parts: number }> => {
    await reportProgress(step, "parsing", 5);
    const parsed = await step.runAction(internal.ingestion.docs.parse.parse, { sourceId });
    if (parsed.kind !== "transcribe") return { result: parsed.kind, parts: 0 };

    const markdownIds: Id<"_storage">[] = [];
    for (let i = 0; i < parsed.parts.length; i++) {
      await reportProgress(step, `transcribing ${i + 1}/${parsed.parts.length}`, 10 + Math.round((80 * i) / parsed.parts.length));
      const p = parsed.parts[i];
      markdownIds.push(
        await step.runAction(internal.ingestion.docs.parse.transcribePart, {
          sourceId,
          storageId: p.storageId,
          part: i + 1,
          parts: parsed.parts.length,
          firstPage: p.firstPage,
          lastPage: p.lastPage,
        }),
      );
    }
    await reportProgress(step, "saving", 95);
    await step.runAction(internal.ingestion.docs.parse.finalize, {
      sourceId,
      partMarkdownIds: markdownIds,
      partPdfIds: parsed.parts.map((p) => p.storageId),
      meta: parsed.meta,
    });
    return { result: "transcribed", parts: parsed.parts.length };
  });
