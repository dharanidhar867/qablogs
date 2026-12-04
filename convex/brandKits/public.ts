import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { appError } from "../lib/errors";
import { orgMutation, orgQuery } from "../lib/functions";
import { claimUpload, deleteUpload } from "../lib/uploads";
import { getOwnSite } from "../sites/access";
import { imageStyleValidator } from "../sites/schema";
import { checkImage, cleanList, MAX_LOGO_BYTES, MAX_MEDIA, MAX_MEDIA_BYTES, normaliseColors, type ListField } from "./rules";

/**
 * M03.3 brand kit: colours, image style, words/claims to avoid, disclaimers, logo and the
 * client's own photos. Uploads: `generateUploadUrl` → POST the file → `setLogo` / `addMedia`,
 * which check type and size and delete files they reject.
 */

type OrgCtx = QueryCtx & { org: Doc<"organizations"> };

async function getKit(ctx: OrgCtx, siteId: Id<"sites">): Promise<Doc<"brandKits">> {
  await getOwnSite(ctx, siteId);
  const kit = await ctx.db
    .query("brandKits")
    .withIndex("by_site", (q) => q.eq("siteId", siteId))
    .unique();
  if (!kit) throw appError("NOT_FOUND", "Brand kit not found");
  return kit;
}

export const get = orgQuery({
  args: { siteId: v.id("sites") },
  handler: async (ctx, { siteId }) => {
    const kit = await getKit(ctx, siteId);
    return {
      colors: kit.colors,
      imageStyle: kit.imageStyle,
      bannedWords: kit.bannedWords,
      bannedClaims: kit.bannedClaims,
      requiredDisclaimers: kit.requiredDisclaimers,
      logo: kit.logoStorageId ? { storageId: kit.logoStorageId, url: await ctx.storage.getUrl(kit.logoStorageId) } : null,
      media: await Promise.all(kit.mediaLibrary.map(async (storageId) => ({ storageId, url: await ctx.storage.getUrl(storageId) }))),
      maxMedia: MAX_MEDIA,
    };
  },
});

export const update = orgMutation({
  args: {
    siteId: v.id("sites"),
    colors: v.optional(v.array(v.string())),
    imageStyle: v.optional(imageStyleValidator),
    bannedWords: v.optional(v.array(v.string())),
    bannedClaims: v.optional(v.array(v.string())),
    requiredDisclaimers: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { siteId, ...args }) => {
    const kit = await getKit(ctx, siteId);
    const patch: Partial<Doc<"brandKits">> = {};
    if (args.colors) {
      const colors = normaliseColors(args.colors);
      if (!Array.isArray(colors)) throw appError("INVALID_ARGUMENT", colors.error);
      patch.colors = colors;
    }
    if (args.imageStyle) patch.imageStyle = args.imageStyle;
    for (const field of ["bannedWords", "bannedClaims", "requiredDisclaimers"] as ListField[]) {
      const value = args[field];
      if (!value) continue;
      const cleaned = cleanList(field, value);
      if (!Array.isArray(cleaned)) throw appError("INVALID_ARGUMENT", `${field}: ${cleaned.error}`);
      patch[field] = cleaned;
    }
    const changed = (Object.keys(patch) as Array<keyof typeof patch>).filter((k) => JSON.stringify(patch[k]) !== JSON.stringify(kit[k]));
    if (changed.length === 0) return;
    await ctx.db.patch(kit._id, { ...patch, updatedAt: Date.now() });
    await audit(
      ctx,
      "brandKit.updated",
      "brandKits",
      kit._id,
      Object.fromEntries(changed.map((k) => [k, kit[k]])),
      Object.fromEntries(changed.map((k) => [k, patch[k]])),
    );
  },
});

/** A short-lived URL to POST one file to. Attach the returned storageId with setLogo / addMedia. */
export const generateUploadUrl = orgMutation({
  args: {},
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

/**
 * Upload result. A rejected file is deleted, so rejection is returned rather than thrown:
 * throwing would roll the delete back. A file owned by another org still throws FORBIDDEN
 * (and is left alone).
 */
export type UploadResult = { ok: true } | { ok: false; error: string };

/** Claim an upload for this org and validate it. Returns a problem (file already deleted) or null. */
async function acceptImage(ctx: MutationCtx, orgId: Id<"organizations">, storageId: Id<"_storage">, maxBytes: number): Promise<string | null> {
  await claimUpload(ctx, orgId, storageId, "brandKit");
  const meta = await ctx.db.system.get(storageId);
  const problem = checkImage(meta ? { contentType: meta.contentType, size: meta.size } : null, maxBytes);
  if (problem) await deleteUpload(ctx, orgId, storageId);
  return problem;
}

/** Set or clear the logo. The previous logo file is deleted. */
export const setLogo = orgMutation({
  args: { siteId: v.id("sites"), storageId: v.union(v.id("_storage"), v.null()) },
  handler: async (ctx, { siteId, storageId }): Promise<UploadResult> => {
    const kit = await getKit(ctx, siteId);
    if (storageId === kit.logoStorageId) return { ok: true };
    if (storageId) {
      const problem = await acceptImage(ctx, ctx.org._id, storageId, MAX_LOGO_BYTES);
      if (problem) return { ok: false, error: problem };
    }
    if (kit.logoStorageId) await deleteUpload(ctx, ctx.org._id, kit.logoStorageId);
    await ctx.db.patch(kit._id, { logoStorageId: storageId ?? undefined, updatedAt: Date.now() });
    await audit(ctx, storageId ? "brandKit.logo_set" : "brandKit.logo_removed", "brandKits", kit._id, kit.logoStorageId ?? null, storageId);
    return { ok: true };
  },
});

export const addMedia = orgMutation({
  args: { siteId: v.id("sites"), storageId: v.id("_storage") },
  handler: async (ctx, { siteId, storageId }): Promise<UploadResult> => {
    const kit = await getKit(ctx, siteId);
    if (kit.mediaLibrary.includes(storageId)) return { ok: true };
    const problem = await acceptImage(ctx, ctx.org._id, storageId, MAX_MEDIA_BYTES);
    if (problem) return { ok: false, error: problem };
    if (kit.mediaLibrary.length >= MAX_MEDIA) {
      await deleteUpload(ctx, ctx.org._id, storageId);
      return { ok: false, error: `At most ${MAX_MEDIA} photos` };
    }
    await ctx.db.patch(kit._id, { mediaLibrary: [...kit.mediaLibrary, storageId], updatedAt: Date.now() });
    await audit(ctx, "brandKit.media_added", "brandKits", kit._id, undefined, storageId);
    return { ok: true };
  },
});

export const removeMedia = orgMutation({
  args: { siteId: v.id("sites"), storageId: v.id("_storage") },
  handler: async (ctx, { siteId, storageId }) => {
    const kit = await getKit(ctx, siteId);
    if (!kit.mediaLibrary.includes(storageId)) throw appError("NOT_FOUND", "Photo not in this brand kit");
    await ctx.db.patch(kit._id, { mediaLibrary: kit.mediaLibrary.filter((id) => id !== storageId), updatedAt: Date.now() });
    await deleteUpload(ctx, ctx.org._id, storageId);
    await audit(ctx, "brandKit.media_removed", "brandKits", kit._id, storageId, undefined);
  },
});
