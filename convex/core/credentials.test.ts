import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import { aadFor, decryptWithKey, encryptWithKey, keyBytes } from "../lib/crypto";
import { newTest, seedOrg } from "../test.helpers";

const key = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

beforeEach(() => {
  process.env.CREDENTIALS_KEY_V1 = key();
  process.env.CREDENTIALS_KEY_V2 = key();
  process.env.CREDENTIALS_KEY_CURRENT = "1";
});
afterEach(() => {
  delete process.env.CREDENTIALS_KEY_V1;
  delete process.env.CREDENTIALS_KEY_V2;
  delete process.env.CREDENTIALS_KEY_CURRENT;
});

describe("credential encryption", () => {
  test("round-trips and is bound to org + kind", async () => {
    const aad = aadFor("orgA", "wordpress");
    const { ciphertext, iv } = await encryptWithKey(keyBytes(1), "s3cret pass", aad);
    expect(await decryptWithKey(keyBytes(1), ciphertext, iv, aad)).toBe("s3cret pass");
    await expect(decryptWithKey(keyBytes(1), ciphertext, iv, aadFor("orgB", "wordpress"))).rejects.toThrow();
    await expect(decryptWithKey(keyBytes(2), ciphertext, iv, aad)).rejects.toThrow();
  });

  test("rotation re-encrypts v1 rows with the current key", async () => {
    const t = newTest();
    const a = await seedOrg(t, "acme");
    const aad = aadFor(a.orgId, "gsc");
    const enc = await encryptWithKey(keyBytes(1), "refresh-token", aad);
    const credentialId = await t.mutation(internal.core.credentials.insert, {
      orgId: a.orgId,
      kind: "gsc",
      ciphertext: enc.ciphertext,
      iv: enc.iv,
      keyVersion: 1,
    });

    process.env.CREDENTIALS_KEY_CURRENT = "2";
    const result = await t.action(internal.core.credentials.rotate, {});
    expect(result).toEqual({ rotated: 1, more: false });

    const cred = await t.query(internal.core.credentials.get, { credentialId });
    expect(cred?.keyVersion).toBe(2);
    expect(await decryptWithKey(keyBytes(2), cred!.ciphertext, cred!.iv, aad)).toBe("refresh-token");
  });
});
