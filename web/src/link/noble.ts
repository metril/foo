// P-256 and SHA-256 for a page without WebCrypto (plain HTTP to another
// machine). A chunk of its own.
import { p256 } from "@noble/curves/nist.js";
export { sha256 } from "@noble/hashes/sha2.js";

export function generate(): { publicKey: Uint8Array<ArrayBuffer>; secret: Uint8Array<ArrayBuffer> } {
  const secret = new Uint8Array(p256.utils.randomSecretKey());
  return { secret, publicKey: new Uint8Array(p256.getPublicKey(secret, false)) };
}

export const sign = (data: Uint8Array, secret: Uint8Array): Uint8Array => p256.sign(data, secret);
