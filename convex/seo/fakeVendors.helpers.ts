import { vi } from "vitest";

/**
 * Test fakes for a whole searchIntelligence run: DataForSEO (every endpoint M07 uses) and the AI
 * gateway tasks keyword_seeds and keyword_relevance. Response shapes follow the real v3 API (see
 * dfs.test.ts). Deterministic: volumes come from `volumeOf`, so tests can predict the filter.
 * Not deployed (multi-dot file name).
 */

export type FakeCalls = { dfs: Array<{ path: string; task: Record<string, unknown> }>; llm: string[]; embedded: string[] };

export type FakeOptions = {
  /** keyword_seeds output. */
  seeds?: { headTerms: Array<{ offering: string; terms: string[] }>; keywords: string[] };
  /** keyword_relevance score per keyword (default: 0.1 for "jobs", else 0.9). */
  relevance?: (keyword: string) => number;
  /** Google's top-10 URLs per keyword (default: `serpUrlsOf`). */
  serp?: (keyword: string) => string[];
  /** Embedding per text (default: `bagOfWords`). */
  embed?: (text: string) => number[];
  /** Return a Response to replace the default for a call (errors, odd payloads). */
  override?: (path: string, task: Record<string, unknown>) => Response | undefined;
};

/**
 * Default SERP: keywords with the same first word share 5 top-10 URLs (so they cluster), plus 5
 * URLs of their own.
 */
export const serpUrlsOf = (k: string) => {
  const topic = k.split(" ")[0];
  const slug = k.replace(/\s+/g, "-");
  return [1, 2, 3, 4, 5].flatMap((n) => [`https://www.${topic}-site${n}.example/${topic}/`, `https://own${n}.example/${slug}`]);
};

/** Default embedding: hashed bag of words, so keywords sharing words are similar. */
export const bagOfWords = (text: string) => {
  const v = new Array<number>(1024).fill(0);
  for (const w of text.toLowerCase().split(/\s+/)) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % 1024;
    v[h] += 1;
  }
  return v;
};

/** Monthly volume the fake reports: "rare" keywords 5, others 100–499. */
export const volumeOf = (k: string) => (k.includes("rare") ? 5 : 100 + ((k.length * 37) % 400));

const labs = (keyword: string) => ({
  se_type: "google",
  keyword,
  keyword_info: { search_volume: volumeOf(keyword), cpc: 1.5, monthly_searches: [{ year: 2026, month: 11, search_volume: volumeOf(keyword) }] },
  keyword_properties: { keyword_difficulty: 20 },
  search_intent_info: { main_intent: "commercial" },
});

const envelope = (result: unknown[], cost: number) => ({
  status_code: 20000,
  cost,
  tasks: [{ status_code: 20000, status_message: "Ok.", cost, result }],
});

function dfs(path: string, task: Record<string, unknown>, opts: FakeOptions): unknown {
  const kws = (task.keywords as string[] | undefined) ?? [];
  switch (path) {
    case "/keywords_data/google_ads/search_volume/live":
      return envelope(kws.map((k) => ({ keyword: k, search_volume: volumeOf(k), cpc: 2, monthly_searches: [] })), 0.075);
    case "/dataforseo_labs/google/bulk_keyword_difficulty/live":
      return envelope([{ items: kws.map((k) => ({ keyword: k, keyword_difficulty: 30 })) }], 0.01);
    case "/dataforseo_labs/google/search_intent/live":
      return envelope([{ items: kws.map((k) => ({ keyword: k, keyword_intent: { label: "informational", probability: 0.8 } })) }], 0.001);
    case "/dataforseo_labs/google/keyword_ideas/live": {
      const items = kws.slice(0, 3).flatMap((s) => [labs(`${s} guide`), labs(`${s} price`)]);
      items.push(labs("clove dental offers"), labs("dentist jobs mumbai"), labs("rare dental thing"));
      return envelope([{ items }], 0.05);
    }
    case "/dataforseo_labs/google/related_keywords/live":
      return envelope([{ items: [{ keyword_data: labs(`${task.keyword} benefits`), depth: 1 }] }], 0.02);
    case "/dataforseo_labs/google/keyword_suggestions/live":
      return envelope([{ items: [labs(`${task.keyword} for seniors`)] }], 0.02);
    case "/dataforseo_labs/google/ranked_keywords/live": {
      const item = (keyword: string, rank: number) => ({ keyword_data: labs(keyword), ranked_serp_element: { serp_item: { type: "organic", rank_group: rank, url: `https://${task.target}/x` } } });
      const brand = task.target === "clovedental.in" ? "clove dental pune" : "smile clinic pune";
      return envelope([{ items: [item("root canal treatment pune", 4), item(brand, 1), item("dental implants pune", 6)] }], 0.02);
    }
    case "/serp/google/organic/live/advanced": {
      const urls = (opts.serp ?? serpUrlsOf)(String(task.keyword));
      const items = urls.map((url, i) => ({ type: "organic", rank_group: i + 1, url, domain: new URL(url).hostname, title: `Result ${i + 1}` }));
      return envelope([{ keyword: task.keyword, item_types: ["organic"], items }], 0.004);
    }
    default:
      throw new Error(`fakeVendors: unexpected DataForSEO path ${path}`);
  }
}

const aiResponse = (output: unknown) =>
  new Response(
    JSON.stringify({
      id: "resp",
      model: "anthropic/x",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      usage: { input_tokens: 100, output_tokens: 50 },
      cost: { total: 0.002 },
    }),
    { status: 200 },
  );

export function fakeSeoVendors(opts: FakeOptions = {}): FakeCalls {
  process.env.CONCENTRATE_API_KEY = "sk-test";
  process.env.DATAFORSEO_LOGIN = "login";
  process.env.DATAFORSEO_PASSWORD = "pass";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  const calls: FakeCalls = { dfs: [], llm: [], embedded: [] };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes("dataforseo.com/v3")) {
      const path = new URL(url).pathname.replace(/^\/v3/, "");
      const task = (body as Array<Record<string, unknown>>)[0];
      calls.dfs.push({ path, task });
      const o = opts.override?.(path, task);
      if (o) return o;
      return new Response(JSON.stringify(dfs(path, task, opts)), { status: 200 });
    }
    if (url.includes("openrouter.ai")) {
      const input = body.input as string[];
      calls.embedded.push(...input);
      const o = opts.override?.("openrouter:embeddings", body);
      if (o) return o;
      const embed = opts.embed ?? bagOfWords;
      return new Response(
        JSON.stringify({ model: "voyage-4-large", data: input.map((t, i) => ({ index: i, embedding: embed(t) })), usage: { total_tokens: 10, cost: 0.00001 } }),
        { status: 200 },
      );
    }
    const taskName = body.metadata?.task as string;
    calls.llm.push(taskName);
    const o = opts.override?.(`ai:${taskName}`, body);
    if (o) return o;
    if (taskName === "keyword_seeds") {
      return aiResponse(opts.seeds ?? { headTerms: [{ offering: "Dental Implants", terms: ["tooth implant"] }], keywords: ["how long do dental implants last"] });
    }
    if (taskName === "keyword_relevance") {
      const user = (body.input as Array<{ content: Array<{ text?: string }> }>).at(-1)!.content.map((c) => c.text ?? "").join("");
      const listed = [...user.matchAll(/^(\d+)\. (.+)$/gm)].map((m) => ({ n: Number(m[1]), k: m[2] }));
      const score = opts.relevance ?? ((k: string) => (k.includes("jobs") ? 0.1 : 0.9));
      return aiResponse({ scores: listed.map(({ n, k }) => ({ n, relevance: score(k) })) });
    }
    if (taskName === "cluster_name") {
      // Names each cluster "Topic: <first keyword>"; primary is the second keyword when there is one.
      const user = (body.input as Array<{ content: Array<{ text?: string }> }>).at(-1)!.content.map((c) => c.text ?? "").join("");
      const blocks = user.split(/^(\d+)\.\n/m).slice(1);
      const clusters: Array<{ n: number; name: string; primary: string }> = [];
      for (let i = 0; i < blocks.length; i += 2) {
        const kws = [...blocks[i + 1].matchAll(/^ {3}- (.+?) · /gm)].map((m) => m[1]);
        clusters.push({ n: Number(blocks[i]), name: `  "Topic: ${kws[0]}"  `, primary: (kws[1] ?? kws[0]).toUpperCase() });
      }
      return aiResponse({ clusters });
    }
    throw new Error(`fakeVendors: unexpected AI task ${taskName}`);
  });
  return calls;
}
