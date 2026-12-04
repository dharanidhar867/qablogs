import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { appError } from "./errors";

/**
 * Envelope-style secret storage (architecture §19.2): AES-256-GCM with a random 96-bit IV per
 * record and additional authenticated data binding the ciphertext to its org and kind.
 *
 * Keys: CREDENTIALS_KEY_V1..Vn (32 random bytes, base64) and CREDENTIALS_KEY_CURRENT=<n>.
 * Only call from internal actions. Never log or return plaintext to clients.
 */

const ALGORITHM = "AES-GCM";

export function currentKeyVersion(): number {
  const raw = process.env.CREDENTIALS_KEY_CURRENT;
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) {
    throw appError("CONFIG_MISSING", "CREDENTIALS_KEY_CURRENT must be set to a positive integer");
  }
  return n;
}

export function keyBytes(version: number): Uint8Array {
  const b64 = process.env[`CREDENTIALS_KEY_V${version}`];
  if (!b64) throw appError("CONFIG_MISSING", `CREDENTIALS_KEY_V${version} is not set`);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (bytes.length !== 32) throw appError("CONFIG_MISSING", `CREDENTIALS_KEY_V${version} must be 32 bytes (base64)`);
  return bytes;
}

async function importKey(raw: Uint8Array): Promise<CryptoKey> {
  return await crypto.subtle.importKey("raw", raw as BufferSource, { name: ALGORITHM }, false, ["encrypt", "decrypt"]);
}

export function aadFor(orgId: string, kind: string): Uint8Array {
  return new TextEncoder().encode(`credential:${orgId}:${kind}`);
}

export async function encryptWithKey(
  raw: Uint8Array,
  plaintext: string,
  aad: Uint8Array,
): Promise<{ ciphertext: ArrayBuffer; iv: ArrayBuffer }> {
  const key = await importKey(raw);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv, additionalData: aad as BufferSource },
    key,
    new TextEncoder().encode(plaintext),
  );
  return { ciphertext, iv: iv.buffer as ArrayBuffer };
}

export async function decryptWithKey(
  raw: Uint8Array,
  ciphertext: ArrayBuffer,
  iv: ArrayBuffer,
  aad: Uint8Array,
): Promise<string> {
  const key = await importKey(raw);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: ALGORITHM, iv: new Uint8Array(iv), additionalData: aad as BufferSource },
      key,
      ciphertext,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw appError("DECRYPT_FAILED", "Could not decrypt credential (wrong key or tampered data)");
  }
}

/** Encrypt and store a secret. Returns the credential id to keep on the owning row. */
export async function encryptSecret(
  ctx: ActionCtx,
  args: { orgId: Id<"organizations">; kind: string; plaintext: string },
): Promise<Id<"credentials">> {
  const version = currentKeyVersion();
  const { ciphertext, iv } = await encryptWithKey(keyBytes(version), args.plaintext, aadFor(args.orgId, args.kind));
  return await ctx.runMutation(internal.core.credentials.insert, {
    orgId: args.orgId,
    kind: args.kind,
    ciphertext,
    iv,
    keyVersion: version,
  });
}

/** Load and decrypt a secret. `expectedOrgId` guards against using another org's credential. */
export async function decryptSecret(
  ctx: ActionCtx,
  credentialId: Id<"credentials">,
  expectedOrgId: Id<"organizations">,
): Promise<string> {
  const cred = await ctx.runQuery(internal.core.credentials.get, { credentialId });
  if (!cred) throw appError("NOT_FOUND", "Credential not found");
  if (cred.orgId !== expectedOrgId) throw appError("FORBIDDEN", "Credential belongs to another organization");
  return await decryptWithKey(keyBytes(cred.keyVersion), cred.ciphertext, cred.iv, aadFor(cred.orgId, cred.kind));
}
