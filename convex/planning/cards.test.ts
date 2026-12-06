import { describe, expect, test } from "vitest";
import type { Id } from "../_generated/dataModel";
import type { TopicCardOutput } from "../ai/prompts/topicPlan";
import { chooseTitle, normaliseCards, urlKey, type PlanContext } from "./cards";

const cid = (n: number) => `clusters_${n}` as unknown as Id<"clusters">;

const CTX: PlanContext = {
  clusters: [
    { ref: "c1", clusterId: cid(1), primaryKeyword: "dental implants cost", score: 100, relevance: 0.9, kd: 12, volume: 900, coveredByUrl: null },
    { ref: "c2", clusterId: cid(2), primaryKeyword: "implants vs bridges", score: 60, relevance: 0.8, kd: 8, volume: 300, coveredByUrl: "https://abc.example/blog/implants-vs-bridges" },
  ],
  inventoryUrls: ["https://abc.example/blog/implants-vs-bridges"],
  linkTargetUrls: ["https://abc.example/implants", "https://abc.example/book"],
  ctas: [{ text: "Book a consultation", url: "https://abc.example/book" }],
  offerings: ["Dental Implants", "Braces"],
  pillars: ["Restorative dentistry"],
  homepage: "https://abc.example/",
  count: 5,
};

function card(over: Partial<TopicCardOutput> = {}): TopicCardOutput {
  return {
    cluster: "c1",
    kind: "new",
    refreshTargetUrl: null,
    titleOptions: ["Dental Implants Cost in Pune: A 2026 Price Guide", "Save on implants", "How much do implants cost?"],
    primaryKeyword: "dental implants cost",
    secondaryKeywords: ["implant price", "Implant Price", "dental implants cost", "tooth implant cost"],
    questionsToAnswer: ["How much is one implant?"],
    searchIntent: "commercial",
    funnelStage: "mofu",
    contentType: "cost-guide",
    targetPersona: "Adults missing teeth",
    angle: "Real price ranges from this clinic",
    positioningNote: "15 years of implant work",
    pillar: "restorative DENTISTRY",
    offeringsToFeature: ["dental implants", "Whitening"],
    cta: { text: "Book now", url: "https://abc.example/book/" },
    internalLinkTargets: ["https://www.abc.example/implants", "https://evil.example/x", "https://abc.example/implants#top"],
    ...over,
  };
}

describe("topic cards (M08.2)", () => {
  test("a good card maps to its cluster, with names, links and scores resolved", () => {
    const { topics, rejected } = normaliseCards([card()], CTX);
    expect(rejected).toEqual([]);
    expect(topics[0]).toMatchObject({
      clusterId: cid(1),
      chosenTitle: "Dental Implants Cost in Pune: A 2026 Price Guide",
      secondaryKeywords: ["implant price", "tooth implant cost"],
      pillar: "Restorative dentistry",
      offeringsToFeature: ["Dental Implants"],
      cta: { text: "Book now", url: "https://abc.example/book" },
      internalLinkTargets: ["https://abc.example/implants"],
      scores: { opportunity: 100, relevance: 0.9, kd: 12, volume: 900 },
      tier: "standard",
      source: "keyword_research",
    });
  });

  test("unknown or repeated clusters, bad refresh targets and extra cards are dropped", () => {
    const { topics, rejected } = normaliseCards(
      [
        card({ cluster: "c9" }),
        card(),
        card({ titleOptions: ["Another implants post"] }),
        card({ cluster: "c2", kind: "refresh", refreshTargetUrl: "https://abc.example/implants" }),
      ],
      CTX,
    );
    expect(topics).toHaveLength(1);
    expect(rejected.map((r) => r.reason)).toEqual([
      "unknown cluster c9",
      "cluster c1 used twice",
      "refresh target not an existing post: https://abc.example/implants",
    ]);

    const capped = normaliseCards([card(), card({ cluster: "C2" })], { ...CTX, count: 1 });
    expect(capped.topics).toHaveLength(1);
    expect(capped.rejected[0].reason).toBe("more topics than asked for");
  });

  test("a refresh card keeps the inventory URL; unusable fields fall back safely", () => {
    const { topics } = normaliseCards(
      [card({ cluster: "c2", kind: "refresh", refreshTargetUrl: "https://www.abc.example/blog/implants-vs-bridges/", pillar: "Nope", cta: { text: "Go", url: "https://elsewhere.example" } })],
      CTX,
    );
    expect(topics[0]).toMatchObject({ kind: "refresh", refreshTargetUrl: "https://abc.example/blog/implants-vs-bridges", cta: { text: "Book a consultation", url: "https://abc.example/book" } });
    expect(topics[0]).not.toHaveProperty("pillar");

    const noCtas = normaliseCards([card({ cta: { text: "Call", url: "https://x.example" } })], { ...CTX, ctas: [] });
    expect(noCtas.topics[0].cta).toEqual({ text: "Call", url: "https://abc.example/" });
  });

  test("titles: the first ≤ 60 characters, else the shortest", () => {
    expect(chooseTitle(["x".repeat(70), "short one", "y".repeat(10)])).toBe("short one");
    expect(chooseTitle(["x".repeat(80), "y".repeat(65)])).toBe("y".repeat(65));
    expect(chooseTitle([])).toBeNull();
    expect(urlKey("https://WWW.Abc.example/a/#x")).toBe("https://abc.example/a");
  });
});
