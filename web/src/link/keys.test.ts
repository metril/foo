import { createHash, createPublicKey, verify } from "node:crypto";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createKey, forgetKey, loadKey } from "./keys.ts";

beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(() => vi.unstubAllGlobals());

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
function verifies(publicKey: Uint8Array, text: string, signature: Uint8Array) {
  const key = createPublicKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x: b64(publicKey.subarray(1, 33)), y: b64(publicKey.subarray(33)) },
  });
  return verify("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }, signature);
}
const id = (publicKey: Uint8Array) => createHash("sha256").update(publicKey).digest("hex").slice(0, 32);

/** What IndexedDB holds for `host`. */
function record(host: string): Promise<{ private?: CryptoKey }> {
  return new Promise((resolve) => {
    indexedDB.open("foo").onsuccess = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      db.transaction("keys").objectStore("keys").get(host).onsuccess = (got) =>
        resolve((got.target as IDBRequest).result);
    };
  });
}

it("keeps a key for each host, which signs", async () => {
  expect(await loadKey("a")).toBeUndefined();
  const made = await createKey("a");
  await createKey("b");
  const loaded = (await loadKey("a"))!;
  expect(loaded.publicKey).toHaveLength(65);
  expect(loaded.publicKey).toEqual(made.publicKey);
  expect(loaded.id).toBe(id(loaded.publicKey));
  expect((await loadKey("b"))!.id).not.toBe(loaded.id);
  expect(verifies(loaded.publicKey, "text", await loaded.sign("text"))).toBe(true);

  await forgetKey("a", "another");
  expect(await loadKey("a")).toBeDefined();
  await forgetKey("a", loaded.id);
  expect(await loadKey("a")).toBeUndefined();
  expect(await loadKey("b")).toBeDefined();
});

it("cannot be exported", async () => {
  await createKey("a");
  const stored = (await record("a")).private!;
  expect(stored.extractable).toBe(false);
  await expect(crypto.subtle.exportKey("jwk", stored)).rejects.toThrow();
});

it("signs through noble without crypto.subtle", async () => {
  const random = crypto.getRandomValues.bind(crypto);
  vi.stubGlobal("crypto", { getRandomValues: random });
  await createKey("a");
  const key = (await loadKey("a"))!;
  expect(key.id).toBe(id(key.publicKey));
  expect(verifies(key.publicKey, "text", await key.sign("text"))).toBe(true);
});
