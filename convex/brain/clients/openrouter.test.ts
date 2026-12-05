import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { isAppError } from "../../lib/errors";
import { EMBED_BATCH_SIZE, embed, keyInfo, rerank } from "./openrouter";

type Call = { url: string; method: string; body: Record<string, unknown> | undefined; auth: string | null };

/** A fake fetch that records calls and answers with `respond(body)`. */
function fakeFetch(respond: (body: Record<string, unknown> | undefined, url: string) => Response) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, method: String(init.method), body, auth: new Headers(init.headers).get("authorization") });
    return respond(body, url);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const vec = (seed: number, dims = 1024) => Array.from({ length: dims }, (_, i) => ((i + seed) % 10) / 10);

const embeddingsFor = (input: string[], dims = 1024) =>
  json({
    object: "list",
    model: "mongodb/voyage-4-large",
    data: input.map((_, i) => ({ object: "embedding", index: i, embedding: vec(i, dims) })),
    usage: { prompt_tokens: input.length * 10, total_tokens: input.length * 10, cost: input.length * 0.000001 },
  });

async function expectCode(p: Promise<unknown>, code: string, retryable?: boolean) {
  try {
    await p;
  } catch (e) {
    expect(isAppError(e)).toBe(true);
    if (isAppError(e)) {
      expect(e.data.code).toBe(code);
      if (retryable !== undefined) expect(e.data.retryable).toBe(retryable);
    }
    return;
  }
  throw new Error(`Expected ${code}`);
}

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
});
afterEach(() => {
  delete process.env.OPENROUTER_API_KEY;
});

describe("embed", () => {
  test("sends model, input_type and data_collection deny; returns vectors, tokens and cost", async () => {
    const f = fakeFetch((b) => embeddingsFor(b!.input as string[]));
    const r = await embed(["a", "b"], { model: "mongodb/voyage-4-large", inputType: "document", fetchImpl: f.impl });
    expect(f.calls[0].url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(f.calls[0].auth).toBe("Bearer sk-or-v1-test");
    expect(f.calls[0].body).toMatchObject({
      model: "mongodb/voyage-4-large",
      input: ["a", "b"],
      input_type: "document",
      provider: { data_collection: "deny" },
    });
    expect(r.vectors).toHaveLength(2);
    expect(r.vectors[1]).toEqual(vec(1));
    expect(r).toMatchObject({ tokens: 20, calls: 1 });
    expect(r.costUsd).toBeCloseTo(0.000002);
  });

  test("batches 128 per request and keeps the input order", async () => {
    const f = fakeFetch((b) => embeddingsFor(b!.input as string[]));
    const texts = Array.from({ length: EMBED_BATCH_SIZE * 2 + 5 }, (_, i) => `t${i}`);
    const r = await embed(texts, { model: "m", inputType: "document", fetchImpl: f.impl });
    expect(f.calls.map((c) => (c.body!.input as string[]).length)).toEqual([128, 128, 5]);
    expect(r.vectors).toHaveLength(texts.length);
    expect(r.calls).toBe(3);
    expect(r.tokens).toBe(texts.length * 10);
  });

  test("puts vectors back in input order when the response is shuffled", async () => {
    const f = fakeFetch(() =>
      json({ data: [{ index: 1, embedding: vec(1) }, { index: 0, embedding: vec(0) }], usage: { total_tokens: 2 } }),
    );
    const r = await embed(["x", "y"], { model: "m", inputType: "query", fetchImpl: f.impl });
    expect(r.vectors[0]).toEqual(vec(0));
    expect(r.vectors[1]).toEqual(vec(1));
    expect(r.costUsd).toBe(0);
  });

  test("a model with the wrong dimensions is a non-retryable validation error", async () => {
    const f = fakeFetch((b) => embeddingsFor(b!.input as string[], 1536));
    await expectCode(embed(["a"], { model: "openai/text-embedding-3-small", inputType: "document", fetchImpl: f.impl }), "VALIDATION_FAILED", false);
  });

  test("empty texts and a missing key are rejected before any call", async () => {
    const f = fakeFetch(() => json({}));
    await expectCode(embed(["ok", " "], { model: "m", inputType: "document", fetchImpl: f.impl }), "INVALID_ARGUMENT");
    delete process.env.OPENROUTER_API_KEY;
    await expectCode(embed(["ok"], { model: "m", inputType: "document", fetchImpl: f.impl }), "CONFIG_MISSING");
    expect(f.calls).toHaveLength(0);
  });

  test("a short response is a retryable vendor error", async () => {
    const f = fakeFetch(() => json({ data: [{ index: 0, embedding: vec(0) }] }));
    await expectCode(embed(["a", "b"], { model: "m", inputType: "document", fetchImpl: f.impl }), "VENDOR_ERROR", true);
  });
});

describe("errors", () => {
  const err = (status: number, error_type: string, headers: Record<string, string> = {}) =>
    fakeFetch(() => json({ error: { code: status, message: "nope", metadata: { error_type } } }, status, headers)).impl;
  const run = (impl: typeof fetch) => embed(["a"], { model: "m", inputType: "document", fetchImpl: impl });

  test("429 is a retryable rate limit that honours Retry-After", async () => {
    try {
      await run(err(429, "rate_limit_exceeded", { "retry-after": "7" }));
      throw new Error("expected error");
    } catch (e) {
      expect(isAppError(e, "VENDOR_RATE_LIMIT")).toBe(true);
      if (isAppError(e)) expect(e.data).toMatchObject({ retryable: true, retryAfterMs: 7000 });
    }
  });
  test("401 is an auth error; 402 without Retry-After means no credits", async () => {
    await expectCode(run(err(401, "authentication")), "VENDOR_AUTH", false);
    await expectCode(run(err(402, "payment_required")), "INSUFFICIENT_CREDITS", false);
  });
  test("402 with Retry-After (in-flight budget) and 5xx are retried; 400 is not", async () => {
    await expectCode(run(err(402, "payment_required", { "retry-after": "2" })), "VENDOR_RATE_LIMIT", true);
    await expectCode(run(err(503, "provider_unavailable")), "VENDOR_ERROR", true);
    await expectCode(run(err(502, "provider_overloaded")), "VENDOR_ERROR", true);
    await expectCode(run(err(400, "invalid_request")), "VENDOR_ERROR", false);
  });
  test("a network failure is retryable", async () => {
    const impl = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expectCode(run(impl), "VENDOR_ERROR", true);
  });
});

describe("rerank", () => {
  test("sends query, documents and top_n; returns results sorted by score", async () => {
    const f = fakeFetch(() =>
      json({
        model: "mongodb/rerank-3",
        results: [
          { index: 0, relevance_score: 0.2, document: { text: "a" } },
          { index: 2, relevance_score: 0.9, document: { text: "c" } },
          { index: 9, relevance_score: 0.99 }, // out of range: dropped
        ],
        usage: { total_tokens: 300, cost: 0.000015 },
      }),
    );
    const r = await rerank("q", ["a", "b", "c"], { model: "mongodb/rerank-3", topN: 10, fetchImpl: f.impl });
    expect(f.calls[0].url).toBe("https://openrouter.ai/api/v1/rerank");
    expect(f.calls[0].body).toMatchObject({ model: "mongodb/rerank-3", query: "q", documents: ["a", "b", "c"], top_n: 3 });
    expect(r.results).toEqual([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.2 },
    ]);
    expect(r).toMatchObject({ tokens: 300, costUsd: 0.000015 });
  });

  test("no documents means no call", async () => {
    const f = fakeFetch(() => json({}));
    expect((await rerank("q", [], { model: "m", fetchImpl: f.impl })).results).toEqual([]);
    expect(f.calls).toHaveLength(0);
  });
});

describe("keyInfo", () => {
  test("GETs /key and maps the fields", async () => {
    const f = fakeFetch(() => json({ data: { label: "sk-or-v1-ab...cd", limit: 10, limit_remaining: 9.5, usage: 0.5, is_free_tier: false } }));
    expect(await keyInfo({ fetchImpl: f.impl })).toEqual({
      label: "sk-or-v1-ab...cd",
      limitUsd: 10,
      limitRemainingUsd: 9.5,
      usageUsd: 0.5,
      isFreeTier: false,
    });
    expect(f.calls[0]).toMatchObject({ url: "https://openrouter.ai/api/v1/key", method: "GET", body: undefined });
  });
});
