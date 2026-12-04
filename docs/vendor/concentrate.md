# concentrate.ai: what we know (for M01 AI Gateway)

**Sources:**
- The OpenAPI spec, saved in this folder as `concentrate-openapi.json` (OpenAPI 3.0.3, "Responses API 1.0.0"). This is authoritative for field names.
- Docs pages pasted by the project owner: Introduction, Create Response, Create Message, List/Get Model, Request Parameters, Structured Output, Prompt Caching.
- The public `GET /v1/models?author.slug=anthropic` response.

**Still to read:** Error Handling, Streaming, Auto routing, Multi-Modal.

## Endpoint and auth

| Item | Value |
| --- | --- |
| Base URL | `https://api.concentrate.ai` (paths are under `/v1`) |
| Auth | `Authorization: Bearer <API key>` |
| Generate | `POST /v1/responses`. Also available: `/v1/messages` (Anthropic-compatible, beta), `/v1/messages/count_tokens`, `/v1/chat/completions` |
| Models | `GET /v1/models` (public; dot-notation filters), `GET /v1/models/{model}`, `GET /v1/models/{model}/providers/{provider}` |
| Health | `GET /v1/responses/health` |

## Request (`POST /v1/responses`): the fields we use

```jsonc
{
  "model": "claude-sonnet-5-5",           // or "anthropic/claude-sonnet-5-5"; required
  "input": [                                // required: string or array of items
    { "role": "developer", "content": [
        { "type": "input_text", "text": "<stable rules + business profile>",
          "cache_control": { "type": "ephemeral", "ttl": "1h" } } ] },
    { "role": "user", "content": [
        { "type": "input_text", "text": "<per-request task>" },
        { "type": "input_file", "file_data": "data:application/pdf;base64,..." } ] }
  ],
  "text": { "format": { "type": "json_schema", "name": "brief", "strict": true,
                        "schema": { /* JSON Schema, additionalProperties:false */ } } },
  "reasoning": { "effort": "high" },        // none|minimal|low|medium|high|xhigh|max (snaps to nearest supported)
  "max_output_tokens": 32000,               // ALWAYS set: caps cost and the balance hold
  "stream": true,                           // long drafts
  "metadata": { "orgId": "...", "task": "draft" },   // up to 16 pairs
  "safety_identifier": "<org id>",
  "routing": {
    "provider": { "whitelist": ["anthropic", "azure"], "fallbacks": ["anthropic", "azure"] },
    "model": { "fallbacks": ["claude-opus-5-5"] }
  },
  "zdr": { "enabled": true }                // optional, per request (can only tighten key settings)
}
```

**Input items:**
- **Messages:** role `user | assistant | system | developer`. Content is a string or blocks:
  - `input_text`
  - `input_image` (`image_url`)
  - `input_file`: PDF via `file_data` as a `data:application/pdf;base64,` URL, or `file_url` + `filename`
- **Tool turns:** `function_call` and `function_call_output` items.

**`instructions`:** placed before the developer messages, so changing it breaks the cache. Keep the stable system prompt as the first `developer` message instead.

**Not supported on Claude 5.5 routes:**
- `temperature` / `top_p` (`supports.temperature: false`)
- `previous_response_id` / `store`
- `background`
- the batch API (`capabilities.batch: false`)

## Response

```jsonc
{
  "id": "resp_...", "object": "response", "model": "anthropic/claude-sonnet-5-5",
  "status": "completed",            // completed | in_progress | incomplete | failed | cancelled | queued
  "incomplete_details": { "reason": "max_output_tokens" },   // or content_filter, provider-specific
  "error": { "code": "...", "message": "...", "type": "...", "param": null },  // when failed
  "output": [
    { "type": "reasoning", ... },                       // may appear; ignore
    { "type": "message", "role": "assistant", "status": "completed",
      "content": [ { "type": "output_text", "text": "..." }   // or { "type": "refusal", "refusal": "..." }
      ] },
    { "type": "function_call", ... }
  ],
  "usage": {
    "input_tokens": 0,                  // already includes cache reads + writes
    "input_tokens_details": { "cached_tokens": 0, "cache_write_tokens": 0 },
    "output_tokens": 0, "output_tokens_details": { "reasoning_tokens": 0 },
    "total_tokens": 0
  },
  "cost": { "total": 0.0, "byok": false, "breakdown": { /* per model/provider */ } }
}
```

**Errors:** HTTP status plus body `{ "error": { "code", "message", "type", "param" } }`. Statuses:
- `400`
- `401`
- `402 insufficient_credits`
- `424` provider unavailable
- `429 rate_limit_exceeded` (respect `Retry-After`)
- `500`, `503`, `504`

## Prompt caching (Claude)

- `cache_control: { "type": "ephemeral", "ttl": "5m" | "1h" }` on content blocks, messages or tools.
- Only **Anthropic and Bedrock** routes cache Claude. Other providers ignore it.
- Max 4 markers per request; Concentrate keeps the last 4.
- `1h` markers must come before `5m` markers.
- Cost: write 1.25× input (5m) / 2× (1h); read about 0.1× input.
- Check hits via `usage.input_tokens_details.cached_tokens` and `cache_write_tokens`.
- Caches are isolated per API key (Concentrate derives a `prompt_cache_key` when we don't send one).

## Structured output

- `text.format = { type: "json_schema", name, schema, strict?, description? }`.
- `name` must match `^[a-zA-Z0-9_.-]+$`.
- Schema is JSON Schema Draft 7, with `additionalProperties: false` on every object when strict.
- **Native on Anthropic, OpenAI, Gemini and Bedrock.** Elsewhere it falls back to a prompt (best effort).
- The models list says `json_schema` is not supported on **Vertex** (Claude 5.5) or **Bedrock for Opus 5.5**.

## Claude models (`GET /v1/models`)

1M context, 128k max output. Default-tier prices per 1M tokens are the same on every provider (a `region: "us"` tier is about +10%):

| Model | Input | Output | Cache read | `json_schema` providers | Prompt cache providers |
| --- | --- | --- | --- | --- | --- |
| `claude-haiku-5-5` | $0.10 | $0.50 | $0.01 | anthropic, azure, bedrock | anthropic, bedrock |
| `claude-sonnet-5-5` | $2 | $10 | $0.10 | anthropic, azure, bedrock | anthropic, bedrock |
| `claude-opus-5-5` | $4 | $20 | $0.20 | anthropic, azure | anthropic |

## Decisions for the AI Gateway (M01)

1. **Use `POST /v1/responses` with `fetch`.** No vendor SDK is needed; the gateway owns retries.
2. **Routing per call:**
   - `provider.fallbacks: ["anthropic", ...]`. Anthropic is first because it's the only route that both caches and does native `json_schema` for all three models.
   - `provider.whitelist` limited to providers that support the call's needs: for JSON tasks `anthropic, azure` (+ `bedrock` for Haiku/Sonnet).
3. **Cache layout:**
   1. First `developer` message: global rules (`cache_control` 1h).
   2. Second `developer` message: business profile (`cache_control` 1h).
   3. Then the per-request user content.
   
   Don't use top-level `instructions`.
4. **Always set `max_output_tokens`.** Concentrate holds balance and TPM against it.
5. **Cost:** log `cost.total` directly. `modelPrices` is only used to estimate before a call (budget check).
6. **No batch API:** the architecture's batch-discount plan is dropped; bulk jobs run as normal calls through the workpool.
7. **Outcomes:**

   | Response | Gateway outcome |
   | --- | --- |
   | `status: "incomplete"` + `max_output_tokens` | retry once with a higher cap |
   | `refusal` content part, or `incomplete` + `content_filter` | `MODEL_REFUSAL` |
   | `failed` | the error code |

8. **No `temperature`** on Claude 5.5; use `reasoning.effort` instead.

## Streaming (confirmed)

- **Format:** SSE `event: <type>` / `data: <json>`.
- **Events:** `response.created`, `response.in_progress`, `response.output_item.added/done`, `response.content_part.added/done`, `response.output_text.delta/done`, reasoning events, and `response.function_call_arguments.delta/done`.
- **Terminal events:** `response.completed` / `response.incomplete` / `response.failed`, carrying `response` with usage. Their `output` may be abbreviated, so the gateway falls back to the accumulated deltas.
- **Stream `error` event:** `{ code: provider_error | rate_limit_error | insufficient_credits, message }`.
- **Disconnects:** a client disconnect stops generation and billing.

## Errors (confirmed)

**Body shape:** either `{ error: "Type", message, model? }` or `{ error: { code, message, type, param } }`. The gateway reads both.

| Status | Codes | Gateway handling |
| --- | --- | --- |
| 400 | `previous_response_not_found`, `setting_enforced` | not retryable |
| 401 | `invalid_api_key`, `invalid_byok_credentials` | `VENDOR_AUTH` |
| 402 | `insufficient_credits`, `*_total_limit_exceeded`, `*_period_limit_exceeded` (key, user, team, org, membership) | `INSUFFICIENT_CREDITS` |
| 403 | `model_not_allowed`, `provider_not_allowed` | not retryable |
| 404 | `model_not_found` | not retryable |
| 422 | `zdr_unavailable` | not retryable |
| 424 | provider unavailable | retryable |
| 429 | `rate_limit_exceeded`, `flex_capacity_unavailable`; `Retry-After` header or `retry_after` in the body | retryable |
| 500, 503, 504 | | retryable. A 504 may have been partly processed (billed), so the gateway logs every attempt |

## Routing (confirmed)

- **Feature filtering:** the router only considers providers that support every *required* feature of the request. `json_schema`, streaming, file/image input and function calling are **never stripped**: no capable provider means an error, not silent degradation. That's why Vertex is never used for our JSON tasks.
- **Can be stripped** when no provider has everything, least important first:
  1. cache identity (`prompt_cache_*`, `safety_identifier`)
  2. sampling
  3. parallel tool calls
  4. includes
  5. web search
  6. **`reasoning.effort`**
  7. tool choice
  8. higher service tiers
- **Order of providers:**
  1. `routing.provider.fallbacks` (in the order given)
  2. BYOK providers
  3. the rest by `routing.provider.sort` (default `performance`; prompt-cache affinity only applies with live-metric sorts)
- **Retries:** non-streaming requests retry across providers on any error. Streaming requests retry only before the stream starts.
- **When everything fails:** the last provider's error is returned (`424` all failed, `429` all rate-limited, `422` no ZDR provider).
- **Our setup:** plain model slug + `whitelist` + `fallbacks` (Anthropic first). The response `model` (e.g. `anthropic/claude-haiku-5-5`) is logged as `servedModel` in `aiRuns`.

## Multi-modal (confirmed)

- **Images:** `{ type: "input_image", image_url, detail? }`. `detail` doesn't apply to Anthropic or Bedrock.
- **Formats:** PNG, JPEG, GIF, WebP.
- **Claude limits:** at most **100 images** and **32 MB total** per request. Per-image `max_pixels` / `max_dimension` are listed under `image_processing` in Get Model. Exceeding any limit returns a 400.
- **Image URLs:** `/v1/models` reports `supports.input.image.url: false` for Claude routes, so we always send base64 data URLs.
- **PDF:** `input_file` with a `data:application/pdf;base64,` URL; supported on all Claude 5.5 providers.
- **Enforced in the gateway:** `checkAttachments()` validates type, count and size before calling.
