// The one zstd frame that a compressed payload is, as strictly as foo-proto
// reads it.
import { Decompress } from "fzstd";
import { ProtocolError } from "./error.ts";

const MAX_PAYLOAD = 4 << 20;
const MAGIC = 0xfd2fb528;

/** The size the frame declares, having checked that `src` is exactly one. */
function inspect(src: Uint8Array): number | undefined {
  const bad = () => new ProtocolError("bad_zstd");
  const number = (at: number, size: number) => {
    if (at + size > src.length) throw bad();
    let value = 0;
    for (let i = size - 1; i >= 0; i--) value = value * 256 + src[at + i]!;
    return value;
  };
  if (number(0, 4) !== MAGIC) throw bad();
  const descriptor = number(4, 1);
  const single = (descriptor & 0x20) !== 0;
  let at = 5;
  let window = 0;
  if (!single) {
    const byte = number(at++, 1);
    const base = 2 ** (10 + (byte >> 3));
    window = base + (base / 8) * (byte & 7);
  }
  at += [0, 1, 2, 4][descriptor & 3]!;
  const size = [single ? 1 : 0, 2, 4, 8][descriptor >> 6]!;
  const declared = size ? number(at, size) + (size === 2 ? 256 : 0) : undefined;
  at += size;
  if (window > MAX_PAYLOAD || (declared ?? 0) > MAX_PAYLOAD) throw new ProtocolError("payload_too_large");
  for (let last = 0; !last; ) {
    const header = number(at, 3);
    last = header & 1;
    const type = (header >> 1) & 3;
    // A run-length block is one byte, whatever its size says.
    at += 3 + (type === 1 ? 1 : header >> 3);
  }
  if (descriptor & 4) at += 4;
  if (at !== src.length) throw bad();
  return declared;
}

export function unzstd(src: Uint8Array): Uint8Array {
  const declared = inspect(src);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // Streamed, because fzstd's one call pads a frame that is shorter than it says.
    new Decompress((chunk) => {
      total += chunk.length;
      if (total > MAX_PAYLOAD) throw new ProtocolError("payload_too_large");
      chunks.push(chunk);
    }).push(src, true);
  } catch (e) {
    throw e instanceof ProtocolError ? e : new ProtocolError("bad_zstd");
  }
  if (declared !== undefined && total !== declared) throw new ProtocolError("bad_zstd");
  return chunks.length === 1 ? chunks[0]! : concat(chunks, total);
}

export function concat(parts: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
