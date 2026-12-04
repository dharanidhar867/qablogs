import { describe, expect, test } from "vitest";
import { collectStream, extractResult, mapHttpError, parseSse } from "./concentrate";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("parseSse", () => {
  test("handles events split across chunks and CRLF", async () => {
    const events = [];
    for await (const e of parseSse(streamOf(["event: a\r\nda", "ta: {\"x\":1}\r\n\r\nevent: b\n", "data: 2\n\n"]))) events.push(e);
    expect(events).toEqual([
      { event: "a", data: '{"x":1}' },
      { event: "b", data: "2" },
    ]);
  });
});

describe("collectStream", () => {
  const ev = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

  test("returns the terminal response, filling text from deltas when output is abbreviated", async () => {
    const resp = await collectStream(
      streamOf([
        ev("response.created", { response: { id: "r1", status: "in_progress" } }),
        ev("response.output_text.delta", { delta: '{"ok":' }),
        ev("response.output_text.delta", { delta: "true}" }),
        ev("response.completed", { response: { id: "r1", status: "completed", usage: { input_tokens: 5, output_tokens: 2 } } }),
      ]),
    );
    expect(resp.status).toBe("completed");
    expect(extractResult(resp).text).toBe('{"ok":true}');
  });

  test("error events become app errors", async () => {
    await expect(collectStream(streamOf([ev("error", { code: "provider_error", message: "down" })]))).rejects.toSatisfy(
      (e: unknown) => (e as { data: { code: string; retryable: boolean } }).data.retryable === true,
    );
  });

  test("a stream without a terminal event is a retryable error", async () => {
    await expect(collectStream(streamOf([ev("response.created", { response: {} })]))).rejects.toSatisfy(
      (e: unknown) => (e as { data: { code: string } }).data.code === "VENDOR_ERROR",
    );
  });
});

describe("extractResult", () => {
  test("joins text parts, ignores reasoning items, detects refusals", () => {
    expect(
      extractResult({
        output: [
          { type: "reasoning" },
          { type: "message", content: [{ type: "output_text", text: "a" }, { type: "output_text", text: "b" }] },
        ],
      }),
    ).toEqual({ text: "ab", refusal: null });
    expect(extractResult({ output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }).refusal).toBe("no");
  });
});

describe("mapHttpError", () => {
  const data = (e: { data: unknown }) => e.data as { code: string; retryable: boolean; retryAfterMs?: number; message: string };
  test.each([
    [401, "VENDOR_AUTH", false],
    [402, "INSUFFICIENT_CREDITS", false],
    [400, "VENDOR_ERROR", false],
    [404, "VENDOR_ERROR", false],
    [422, "VENDOR_ERROR", false],
    [424, "VENDOR_ERROR", true],
    [429, "VENDOR_RATE_LIMIT", true],
    [500, "VENDOR_ERROR", true],
    [503, "VENDOR_ERROR", true],
    [504, "VENDOR_ERROR", true],
  ])("%i → %s (retryable %s)", (status, code, retryable) => {
    const d = data(mapHttpError(status, {}, null));
    expect(d.code).toBe(code);
    expect(d.retryable).toBe(retryable);
  });

  test("reads both error body shapes and Retry-After", () => {
    expect(data(mapHttpError(404, { error: { code: "model_not_found", message: "nope" } }, null)).message).toContain("model_not_found: nope");
    expect(data(mapHttpError(402, { error: "Insufficient funds", message: "add credits" }, null)).message).toContain("add credits");
    expect(data(mapHttpError(429, {}, "7")).retryAfterMs).toBe(7000);
    expect(data(mapHttpError(429, { retry_after: 3 }, null)).retryAfterMs).toBe(3000);
  });
});
