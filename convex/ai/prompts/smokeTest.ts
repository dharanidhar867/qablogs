import { z } from "zod";
import { definePrompt } from "../prompts";

/** End-to-end check of the gateway: key, routing, structured output, cost logging. */
export const smokeTestPrompt = definePrompt<{ a: number; b: number }>({
  task: "smoke_test",
  version: "v1",
  system: [
    {
      id: "rules",
      text: () => "You are a health check for an API integration. Answer exactly as asked, in the required JSON format.",
    },
  ],
  user: ({ a, b }) => `What is ${a} + ${b}? Set "ok" to true and "sum" to the result.`,
});

/**
 * Same check with a long, stable, cached block (well above the provider's minimum cacheable
 * prefix). Run twice within 5 minutes: the second run should report cache-read tokens.
 */
const STABLE_FILLER = Array.from(
  { length: 400 },
  (_, i) => `Reference line ${i + 1}: this text is constant so the provider can cache it across requests.`,
).join("\n");

export const smokeTestCachedPrompt = definePrompt<{ a: number; b: number }>({
  task: "smoke_test",
  version: "v1",
  system: [
    {
      id: "rules_cached",
      text: () =>
        "You are a health check for an API integration. Answer exactly as asked, in the required JSON format.\n\n" +
        STABLE_FILLER,
      cache: "5m",
    },
  ],
  user: ({ a, b }) => `What is ${a} + ${b}? Set "ok" to true and "sum" to the result.`,
});

export const smokeTestSchema = z.object({
  ok: z.boolean(),
  sum: z.number(),
});
