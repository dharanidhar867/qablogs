import { appError } from "../lib/errors";

/**
 * Minimal client for concentrate.ai's Responses API (docs/vendor/concentrate.md).
 * Only convex/ai may call it (enforced by an ESLint rule).
 */

export const CONCENTRATE_BASE_URL = "https://api.concentrate.ai";

export type CacheControl = { type: "ephemeral"; ttl: "5m" | "1h" };

export type InputContent =
  | { type: "input_text"; text: string; cache_control?: CacheControl }
  | { type: "input_image"; image_url: string }
  | { type: "input_file"; file_data: string };

export type InputMessage = {
  role: "user" | "assistant" | "system" | "developer";
  content: string | InputContent[];
};

export type ConcentrateRequest = {
  model: string;
  input: InputMessage[];
  max_output_tokens: number;
  reasoning?: { effort: string };
  text?: { format: { type: "json_schema"; name: string; schema: object; strict?: boolean } | { type: "text" } };
  stream?: boolean;
  metadata?: Record<string, string>;
  safety_identifier?: string;
  routing?: {
    provider?: { whitelist?: string[]; fallbacks?: string[] };
    model?: { fallbacks?: string[] };
  };
};

export type ConcentrateUsage = {
  input_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number | null };
  output_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
  total_tokens?: number;
};

type OutputContent = { type: "output_text"; text: string } | { type: "refusal"; refusal: string } | { type: string };
type OutputItem = { type?: string; role?: string; content?: OutputContent[] } & Record<string, unknown>;

export type ConcentrateResponse = {
  id?: string;
  model?: string;
  status?: "completed" | "in_progress" | "incomplete" | "failed" | "cancelled" | "queued" | null;
  output?: OutputItem[];
  usage?: ConcentrateUsage | null;
  cost?: { total?: number; byok?: boolean } | null;
  error?: { code?: string; message?: string } | null;
  incomplete_details?: { reason?: string } | null;
};

/** Text and refusal extracted from a response's message items. */
export function extractResult(resp: ConcentrateResponse): { text: string; refusal: string | null } {
  let text = "";
  let refusal: string | null = null;
  for (const item of resp.output ?? []) {
    if (item.type !== undefined && item.type !== "message") continue;
    for (const part of item.content ?? []) {
      if (part.type === "output_text" && "text" in part) text += part.text;
      if (part.type === "refusal" && "refusal" in part) refusal = (refusal ?? "") + part.refusal;
    }
  }
  return { text, refusal };
}

const RETRYABLE_STATUS = new Set([424, 429, 500, 502, 503, 504]);

/**
 * Map an HTTP error to an app error. Concentrate returns either
 * `{ error: { code, message } }` or `{ error: "Type", message: "..." }`.
 */
export function mapHttpError(status: number, body: unknown, retryAfter: string | null) {
  const b = (body ?? {}) as { error?: unknown; message?: unknown };
  const nested = typeof b.error === "object" && b.error !== null ? (b.error as { code?: string; message?: string }) : null;
  const vendorCode = nested?.code ?? (typeof b.error === "string" ? b.error : undefined);
  const message = nested?.message ?? (typeof b.message === "string" ? b.message : undefined) ?? `HTTP ${status}`;
  const detail = `concentrate ${status}${vendorCode ? ` ${vendorCode}` : ""}: ${message}`;
  const bodyRetry = typeof (b as { retry_after?: unknown }).retry_after === "number" ? (b as { retry_after: number }).retry_after : undefined;
  const retryAfterSec = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : bodyRetry;
  const retryAfterMs = retryAfterSec === undefined ? undefined : retryAfterSec * 1000;

  if (status === 401) return appError("VENDOR_AUTH", detail);
  if (status === 402) return appError("INSUFFICIENT_CREDITS", detail);
  if (status === 429) return appError("VENDOR_RATE_LIMIT", detail, true, retryAfterMs);
  if (RETRYABLE_STATUS.has(status)) return appError("VENDOR_ERROR", detail, true, retryAfterMs);
  return appError("VENDOR_ERROR", detail, false);
}

export type SseEvent = { event?: string; data: string };

/** Parse a Server-Sent Events byte stream, buffering partial lines across chunks. */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let data: string[] = [];
  const flush = function* () {
    if (data.length) yield { event, data: data.join("\n") };
    event = undefined;
    data = [];
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line === "") yield* flush();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (done) {
      yield* flush();
      return;
    }
  }
}

/** Collect a streamed response into the same shape as a non-streamed one. */
export async function collectStream(stream: ReadableStream<Uint8Array>): Promise<ConcentrateResponse> {
  let text = "";
  for await (const ev of parseSse(stream)) {
    if (ev.data === "[DONE]") break;
    let payload: { type?: string; delta?: string; response?: ConcentrateResponse; code?: string; message?: string };
    try {
      payload = JSON.parse(ev.data);
    } catch {
      continue;
    }
    const type = payload.type ?? ev.event;
    if (type === "response.output_text.delta" && payload.delta) text += payload.delta;
    if (type === "error") {
      const detail = `concentrate stream error ${payload.code ?? ""}: ${payload.message ?? ""}`;
      if (payload.code === "insufficient_credits") throw appError("INSUFFICIENT_CREDITS", detail);
      if (payload.code === "rate_limit_error") throw appError("VENDOR_RATE_LIMIT", detail, true);
      throw appError("VENDOR_ERROR", detail, payload.code === "provider_error");
    }
    if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
      const resp = payload.response ?? {};
      // Terminal events may omit full output; fall back to the streamed text.
      if (!extractResult(resp).text && text) {
        resp.output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
      }
      return resp;
    }
  }
  throw appError("VENDOR_ERROR", "concentrate stream ended without a terminal event", true);
}

/** POST /v1/responses. Throws app errors (retryable flagged) for HTTP failures and timeouts. */
export async function postResponses(
  body: ConcentrateRequest,
  opts: { apiKey: string; timeoutMs: number },
): Promise<ConcentrateResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(`${CONCENTRATE_BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          Accept: body.stream ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = (e as { name?: string }).name === "AbortError";
      throw appError("VENDOR_ERROR", aborted ? `concentrate timed out after ${opts.timeoutMs} ms` : `concentrate request failed: ${String(e)}`, true);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* non-JSON error body */
      }
      throw mapHttpError(res.status, parsed, res.headers.get("retry-after"));
    }

    if (body.stream) {
      if (!res.body) throw appError("VENDOR_ERROR", "concentrate stream has no body", true);
      return await collectStream(res.body);
    }
    return (await res.json()) as ConcentrateResponse;
  } finally {
    clearTimeout(timer);
  }
}
