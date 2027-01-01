// This browser's key for each host, in IndexedDB. Where the browser can (a
// secure context), the private half never leaves WebCrypto; elsewhere noble
// signs, and the bytes themselves are what is kept.

export interface LoginKey {
  /** The first 16 bytes of the SHA-256 of the public key, in hex. */
  id: string;
  /** An uncompressed P-256 point. */
  publicKey: Uint8Array;
  /** ECDSA P-256 / SHA-256, r then s. */
  sign(text: string): Promise<Uint8Array>;
}

type Bytes = Uint8Array<ArrayBuffer>;
type Pair = { publicKey: Bytes } & ({ private: CryptoKey } | { secret: Bytes });
type Stored = Pair & { id: string };

/** The browser does not let the page keep anything. */
export class StorageError extends Error {}

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
const STORE = "keys";

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function store<T>(mode: IDBTransactionMode, run: (keys: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  try {
    const open = indexedDB.open("foo", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    const db = await done(open);
    try {
      const transaction = db.transaction(STORE, mode);
      const result = await done(run(transaction.objectStore(STORE)));
      // A write counts once the transaction has.
      if (mode === "readwrite") {
        await new Promise((resolve, reject) => {
          transaction.oncomplete = resolve;
          transaction.onabort = () => reject(transaction.error);
        });
      }
      return result;
    } finally {
      db.close();
    }
  } catch (cause) {
    throw new StorageError("storage", { cause });
  }
}

/** noble, which only a page without `crypto.subtle` fetches. */
const noble = () => import("./noble.ts");

function loginKey(record: Stored): LoginKey {
  return {
    id: record.id,
    publicKey: record.publicKey,
    async sign(text) {
      const data = new TextEncoder().encode(text);
      if ("secret" in record) return (await noble()).sign(data, record.secret);
      return new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, record.private, data));
    },
  };
}

export async function loadKey(hostId: string): Promise<LoginKey | undefined> {
  const record = await store<Stored | undefined>("readonly", (keys) => keys.get(hostId));
  return record && loginKey(record);
}

export async function createKey(hostId: string): Promise<LoginKey> {
  let pair: Pair;
  if (crypto.subtle) {
    const made = await crypto.subtle.generateKey(ALGORITHM, false, ["sign", "verify"]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", made.publicKey));
    pair = { publicKey, private: made.privateKey };
  } else {
    pair = (await noble()).generate();
  }
  const digest = crypto.subtle
    ? new Uint8Array(await crypto.subtle.digest("SHA-256", pair.publicKey))
    : (await noble()).sha256(pair.publicKey);
  const id = Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  const record = { ...pair, id };
  await store("readwrite", (keys) => keys.put(record, hostId));
  return loginKey(record);
}

/** Forgets the key `id` of `hostId`, not one that has replaced it. */
export async function forgetKey(hostId: string, id: string): Promise<void> {
  await store("readwrite", (keys) => {
    const got = keys.get(hostId);
    got.addEventListener("success", () => {
      if ((got.result as Stored | undefined)?.id === id) keys.delete(hostId);
    });
    return got;
  });
}
