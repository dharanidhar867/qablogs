import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { aadFor, currentKeyVersion, decryptWithKey, encryptWithKey, keyBytes } from "../lib/crypto";

/** Storage for encrypted credentials. Use lib/crypto.ts encryptSecret/decryptSecret, not these directly. */

export const insert = internalMutation({
  args: {
    orgId: v.id("organizations"),
    kind: v.string(),
    ciphertext: v.bytes(),
    iv: v.bytes(),
    keyVersion: v.number(),
  },
  handler: async (ctx, args) => await ctx.db.insert("credentials", { ...args, createdAt: Date.now() }),
});

export const get = internalQuery({
  args: { credentialId: v.id("credentials") },
  handler: async (ctx, { credentialId }) => await ctx.db.get(credentialId),
});

export const remove = internalMutation({
  args: { credentialId: v.id("credentials") },
  handler: async (ctx, { credentialId }) => {
    if (await ctx.db.get(credentialId)) await ctx.db.delete(credentialId);
  },
});

export const listOlderThan = internalQuery({
  args: { keyVersion: v.number(), limit: v.number() },
  handler: async (ctx, { keyVersion, limit }) =>
    await ctx.db
      .query("credentials")
      .withIndex("by_keyVersion", (q) => q.lt("keyVersion", keyVersion))
      .take(limit),
});

export const replaceCiphertext = internalMutation({
  args: {
    credentialId: v.id("credentials"),
    expectedKeyVersion: v.number(),
    ciphertext: v.bytes(),
    iv: v.bytes(),
    keyVersion: v.number(),
  },
  handler: async (ctx, { credentialId, expectedKeyVersion, ...next }) => {
    const cred = await ctx.db.get(credentialId);
    // Skip if deleted or already rotated by a concurrent run.
    if (!cred || cred.keyVersion !== expectedKeyVersion) return;
    await ctx.db.patch(credentialId, { ...next, rotatedAt: Date.now() });
  },
});

const ROTATE_BATCH = 50;

/**
 * Re-encrypt every credential still on an older key with CREDENTIALS_KEY_CURRENT.
 * Run after adding CREDENTIALS_KEY_V{n+1} and bumping CREDENTIALS_KEY_CURRENT:
 *   npx convex run core/credentials:rotate
 * Keep old key env vars until this finishes.
 */
export const rotate = internalAction({
  args: {},
  handler: async (ctx): Promise<{ rotated: number; more: boolean }> => {
    const current = currentKeyVersion();
    const batch = await ctx.runQuery(internal.core.credentials.listOlderThan, { keyVersion: current, limit: ROTATE_BATCH });
    for (const cred of batch) {
      const aad = aadFor(cred.orgId, cred.kind);
      const plaintext = await decryptWithKey(keyBytes(cred.keyVersion), cred.ciphertext, cred.iv, aad);
      const { ciphertext, iv } = await encryptWithKey(keyBytes(current), plaintext, aad);
      await ctx.runMutation(internal.core.credentials.replaceCiphertext, {
        credentialId: cred._id,
        expectedKeyVersion: cred.keyVersion,
        ciphertext,
        iv,
        keyVersion: current,
      });
    }
    const more = batch.length === ROTATE_BATCH;
    if (more) await ctx.scheduler.runAfter(0, internal.core.credentials.rotate, {});
    return { rotated: batch.length, more };
  },
});
