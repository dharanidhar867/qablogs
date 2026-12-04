import { NonRetryableError, Workpool, type RetryBehavior } from "@convex-dev/workpool";
import type { GenericActionCtx } from "convex/server";
import { v, type Infer } from "convex/values";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { isAppError, isRetryable } from "./lib/errors";

/**
 * M02.1 workpools: one per external provider, so a slow or rate-limited vendor never starves the
 * others. Each module enqueues fan-out work through these (usually via `fanOut` in ops/fanout.ts).
 *
 * Sizes are the spec's starting values (docs/modules/1a-foundation/M02-orchestration.md). Convex
 * advises keeping the total across all pools and the workflow pool near 100 on Pro.
 *
 * Retries: actions are retried by default with the pool's policy, but only errors that are
 * retryable (CONVENTIONS §5). Wrap pool actions with `retryable(...)` below so non-retryable app
 * errors stop immediately instead of burning attempts.
 */

const backoff = (maxAttempts: number, initialBackoffMs: number, base: number): RetryBehavior => ({
  maxAttempts,
  initialBackoffMs,
  base,
});

/** The spec's pool table. maxAttempts counts the first run. */
export const POOL_CONFIG = {
  crawlPool: { maxParallelism: 20, retry: backoff(3, 2_000, 4) },
  /** Firecrawl plan concurrency: Free 2, Hobby 5, Standard 25. Currently the Free plan. */
  firecrawlPool: { maxParallelism: 2, retry: backoff(3, 2_000, 2) },
  /** Haiku. */
  llmFastPool: { maxParallelism: 30, retry: backoff(4, 5_000, 3) },
  /** Sonnet / Opus: long calls. */
  llmWritePool: { maxParallelism: 10, retry: backoff(3, 15_000, 3) },
  embedPool: { maxParallelism: 10, retry: backoff(4, 2_000, 2) },
  /** DataForSEO + GSC. */
  seoPool: { maxParallelism: 10, retry: backoff(3, 2_000, 2) },
  imagePool: { maxParallelism: 5, retry: backoff(2, 5_000, 2) },
  /** Gentle with client CMSs. */
  publishPool: { maxParallelism: 5, retry: backoff(3, 60_000, 4) },
} as const satisfies Record<string, { maxParallelism: number; retry: RetryBehavior }>;

export type PoolName = keyof typeof POOL_CONFIG;
export const POOL_NAMES = Object.keys(POOL_CONFIG) as PoolName[];

export const vPoolName = v.union(
  v.literal("crawlPool"),
  v.literal("firecrawlPool"),
  v.literal("llmFastPool"),
  v.literal("llmWritePool"),
  v.literal("embedPool"),
  v.literal("seoPool"),
  v.literal("imagePool"),
  v.literal("publishPool"),
);
// Compile-time check that the validator lists exactly the configured pools.
const _poolNamesMatch: [Infer<typeof vPoolName>] extends [PoolName] ? ([PoolName] extends [Infer<typeof vPoolName>] ? true : never) : never = true;
void _poolNamesMatch;

function makePool(name: PoolName): Workpool {
  const { maxParallelism, retry } = POOL_CONFIG[name];
  return new Workpool(components[name], {
    maxParallelism,
    retryActionsByDefault: true,
    defaultRetryBehavior: retry,
  });
}

export const pools: Record<PoolName, Workpool> = {
  crawlPool: makePool("crawlPool"),
  firecrawlPool: makePool("firecrawlPool"),
  llmFastPool: makePool("llmFastPool"),
  llmWritePool: makePool("llmWritePool"),
  embedPool: makePool("embedPool"),
  seoPool: makePool("seoPool"),
  imagePool: makePool("imagePool"),
  publishPool: makePool("publishPool"),
};

export function isPoolName(name: string): name is PoolName {
  return Object.prototype.hasOwnProperty.call(POOL_CONFIG, name);
}

/**
 * Wrap a pool action's handler so only retryable errors are retried by the workpool.
 * A non-retryable app error becomes a NonRetryableError whose message keeps the code
 * (`"FETCH_BLOCKED: robots.txt disallows /x"`), which `onComplete` handlers receive.
 *
 *   export const fetchPage = internalAction({ args, handler: retryable(async (ctx, args) => { ... }) });
 */
export function retryable<Args, R>(
  handler: (ctx: GenericActionCtx<DataModel>, args: Args) => Promise<R>,
): (ctx: GenericActionCtx<DataModel>, args: Args) => Promise<R> {
  return async (ctx, args) => {
    try {
      return await handler(ctx, args);
    } catch (e) {
      if (isRetryable(e)) throw e;
      const message = isAppError(e) ? `${e.data.code}: ${e.data.message}` : String(e);
      throw new NonRetryableError(message, { cause: e });
    }
  };
}
