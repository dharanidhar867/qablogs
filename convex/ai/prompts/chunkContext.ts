import { z } from "zod";
import { definePrompt, UNTRUSTED_RULE, untrusted } from "../prompts";

/**
 * M06.4 contextual retrieval (architecture §5.3 step 2). Each chunk gets 1–2 sentences placing it
 * in its document; the prefix is embedded and full-text indexed with the chunk.
 *
 * The document goes in a cached block and chunks are sent in batches against it, so most input is
 * a cache read. Document and chunks come from the client's site or files: untrusted.
 */

export type ChunkContextVars = {
  /** "ABC Dental: Dental implants (service page)" */
  documentLabel: string;
  /** The whole document, or its outline when it is too long. */
  document: string;
  chunks: Array<{ id: string; headingPath: string; text: string }>;
};

export const chunkContextPrompt = definePrompt<ChunkContextVars>({
  task: "chunk_context",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () =>
        `${UNTRUSTED_RULE}\n\nYou help a search index find passages of a business's website and documents. ` +
        "For each chunk you are given, write a short context (1–2 sentences, at most 50 words) that situates the chunk " +
        "within the whole document: which business, which page or document, what the section is about, and what the chunk " +
        "adds (for example prices, a process, a guarantee). Name specific things (the service, product or place) rather " +
        "than saying \"this section\". Don't repeat the chunk, don't add facts that aren't in the document, and don't " +
        "judge or praise. Return one entry per chunk with its id unchanged.",
      cache: "1h",
    },
    {
      id: "document",
      text: ({ documentLabel, document }) => `The document: ${documentLabel}\n\n${untrusted([{ id: "document", text: document }])}`,
      cache: "5m",
    },
  ],
  user: ({ chunks }) =>
    `Write the context for each of these ${chunks.length} chunks of the document.\n\n` +
    untrusted(chunks.map((c) => ({ id: c.id, text: `Heading path: ${c.headingPath || "(none)"}\n\n${c.text}` }))),
});

export const chunkContextSchema = z.object({
  contexts: z.array(z.object({ id: z.string(), context: z.string() })),
});
