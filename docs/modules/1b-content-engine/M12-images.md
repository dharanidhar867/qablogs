# M12: Images

**Purpose:** produce the hero image (plus Open Graph and thumbnail sizes) and inline images for each post. Images come from the client's library, stock or generation, and each one is vision-checked, optimised and given alt text.

**Depends on:** M03 (brand kit, media library), M01 (image brief, vision QC/alt), M09 (image plan), M02 (imagePool). **Used by:** M13 (image checks), M14 (preview), M15 (upload).

**Architecture ref:** [architecture.md §12](../../architecture/architecture.md)

---

## Tables

```ts
images: defineTable({
  orgId: v.id("organizations"), postId: v.id("posts"),
  role: v.union(v.literal("hero"), v.literal("inline")), position: v.optional(v.number()),  // [[img:n]]
  source: v.union(v.literal("client"), v.literal("stock"), v.literal("generated")),
  provider: v.optional(v.string()), providerAssetId: v.optional(v.string()),
  brief: v.any(),                                   // ImageBrief
  originalStorageId: v.id("_storage"),
  variants: v.object({                              // storage ids
    hero1600Webp: v.optional(v.id("_storage")), hero1600Avif: v.optional(v.id("_storage")),
    og1200x630Jpg: v.optional(v.id("_storage")), thumb600Webp: v.optional(v.id("_storage")),
    inline1200Webp: v.optional(v.id("_storage")),
  }),
  alt: v.string(), caption: v.optional(v.string()),
  licence: v.object({ type: v.string(), attribution: v.optional(v.string()), url: v.optional(v.string()) }),
  qc: v.object({ score: v.number(), issues: v.array(v.string()) }),
  attempts: v.number(), costUsd: v.number(),
  status: v.union(v.literal("pending"), v.literal("ready"), v.literal("failed")),
}).index("by_post", ["postId"]),
```

## Contracts

```ts
ImageBrief = {
  subject: string; composition: string; style: "photo" | "flat_illustration" | "3d" | "isometric";
  palette: string[]; mood: string; mustAvoid: string[];       // always includes "text", "logos", "real identifiable people"
  sourcePreference: "client" | "stock" | "generated"; stockQuery?: string;
};
interface ImageProvider { name: string; generate(brief: ImageBrief, size: string): Promise<{ bytes: Uint8Array; costUsd: number }> }
interface StockProvider { search(query: string, orientation: "landscape"): Promise<StockResult[]> }
```

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `production.images.run` | internalAction (imagePool) | per planned image: brief → source → QC → post-process → alt → save |
| `images.brief` | internalAction | M01 `image_brief` (Haiku) from title, angle, section and brand kit |
| `images.route` | pure fn | client library match (by tags/embedding) → `client`; real-world scene (people, places, products) → `stock`; abstract/concept → `generated`; never generate people, staff, medical results, logos or certificates |
| `images.providers.*` | lib | `generated`: primary + fallback provider chosen in settings (candidates: OpenAI GPT Image, Google Imagen, FLUX via fal.ai); `stock`: Unsplash, Pexels (store attribution; trigger Unsplash download endpoint per their guidelines) |
| `images.qc` | internalAction | M01 `image_qc_alt` (Haiku vision): relevance, artefacts, accidental text, brand fit, safety → score; < threshold → retry (max 2), switching source on the second retry |
| `images.process` | internalAction (`"use node"`) | `sharp`: strip EXIF, crop/resize to variants, WebP/AVIF/JPEG, filenames from slug |
| `images.public.replace` | orgMutation / staffMutation | owner or editor uploads or picks a replacement → QC skipped for client uploads, processing still runs |

## Env vars

Per provider: `OPENAI_API_KEY` / `GOOGLE_GENAI_API_KEY` / `FAL_KEY` (whichever are enabled), `UNSPLASH_ACCESS_KEY`, `PEXELS_API_KEY`

## Settings

`images.generator.primary`, `images.generator.fallback`, `images.qcThreshold` (0.7), `images.inlinePerWords` (800), `images.maxAttempts` (3)

## Acceptance criteria

- [ ] Every post has a hero with all variants and alt text ≤ 125 characters.
- [ ] A generated image containing garbled text is rejected by QC and replaced.
- [ ] Stock images store licence and attribution; attribution renders where the licence requires it.
- [ ] Image failures never block a post: after max attempts the post continues with `images.status = failed`, and the editor is notified.

## Task checklist

- [ ] **M12.1** Table + ImageBrief schema
- [ ] **M12.2** Brief prompt
- [ ] **M12.3** Router rules
- [ ] **M12.4** Stock providers (Unsplash, Pexels)
- [ ] **M12.5** Generator provider interface + 2 implementations (decided by eval)
- [ ] **M12.6** Vision QC + alt text
- [ ] **M12.7** sharp processing pipeline
- [ ] **M12.8** Replace-image UI (portal + admin)
