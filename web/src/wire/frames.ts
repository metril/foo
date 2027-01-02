// The frames of docs/protocol.md: varint length, type, varint channel, payload.
import { ProtocolError } from "./error.ts";
import { concat, unzstd } from "./zstd.ts";

export const CONTROL = 1;
export const OUTPUT = 2;
export const INPUT = 3;
export const SNAPSHOT = 4;

const COMPRESSED = 0x80;
const MAX_FRAME = 1 << 20;

/** A minimal LEB128 u32 and where it ends, or undefined when `b` ends first. */
function varint(b: Uint8Array, at: number): [number, number] | undefined {
  let value = 0;
  for (let i = 0; at + i < b.length; i++) {
    const byte = b[at + i]!;
    // The fifth byte has four bits left and cannot continue.
    if (i === 4 && byte > 0x0f) throw new ProtocolError("bad_varint");
    value += (byte & 0x7f) * 128 ** i;
    if (byte < 0x80) {
      if (i > 0 && byte === 0) throw new ProtocolError("bad_varint");
      return [value, at + i + 1];
    }
  }
  return undefined;
}

export class FrameReader {
  /** The start of a frame that is not all here. */
  private parts: Uint8Array[] = [];
  private have = 0;
  /** The bytes worth joining `parts` for. */
  private need = 0;

  constructor(private readonly on: (type: number, channel: number, payload: Uint8Array) => void) {}

  /**
   * Takes more of the stream and reports each frame it completes. Payloads may
   * be views of `chunk`, which must not be written to again. Throws on bad
   * input, after which the stream is of no more use.
   */
  push(chunk: Uint8Array): void {
    if (this.parts.length) {
      this.parts.push(chunk);
      this.have += chunk.length;
      if (this.have < this.need) return;
      chunk = concat(this.parts, this.have);
      this.parts = [];
    }
    let at = 0;
    while (at < chunk.length) {
      const length = varint(chunk, at);
      if (!length) {
        this.need = chunk.length - at + 1;
        break;
      }
      const [n, start] = length;
      if (n > MAX_FRAME) throw new ProtocolError("frame_too_large");
      if (n === 0) throw new ProtocolError("bad_header");
      if (chunk.length - start < n) {
        this.need = start - at + n;
        break;
      }
      at = start + n;
      this.frame(chunk.subarray(start, at));
    }
    if (at < chunk.length) {
      this.parts = [chunk.slice(at)];
      this.have = chunk.length - at;
    }
  }

  private frame(frame: Uint8Array): void {
    const type = frame[0]! & ~COMPRESSED;
    if (type < CONTROL || type > SNAPSHOT) return;
    const channel = varint(frame, 1);
    if (!channel) throw new ProtocolError("bad_header");
    const [id, start] = channel;
    const body = frame.subarray(start);
    this.on(type, id, frame[0]! & COMPRESSED ? unzstd(body) : body);
  }
}

function putVarint(out: number[], value: number): void {
  for (; value >= 0x80; value = Math.floor(value / 128)) out.push((value % 128) | 0x80);
  out.push(value);
}

/** One uncompressed frame. */
export function encodeFrame(type: number, channel: number, payload: Uint8Array): Uint8Array {
  const tail = [type];
  putVarint(tail, channel);
  const head: number[] = [];
  putVarint(head, tail.length + payload.length);
  head.push(...tail);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}
