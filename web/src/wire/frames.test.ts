import { readFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { fromBinary, toJson, type DescMessage } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ClientMessageSchema, ServerMessageSchema } from "../gen/foo_pb.ts";
import { encodeFrame, FrameReader } from "./frames.ts";

interface Case {
  name: string;
  hex: string;
  canonical?: boolean;
  error?: string;
  frames: { kind: string; channel: number; payload: string; message?: { type: string; json: unknown } }[];
}

const { cases } = JSON.parse(
  readFileSync(new URL("../../../proto/vectors/frames.json", import.meta.url), "utf8"),
) as { cases: Case[] };

const KINDS: Record<string, number> = { control: 1, output: 2, input: 3, snapshot: 4 };
const SCHEMAS: Record<string, DescMessage> = {
  "foo.v1.ClientMessage": ClientMessageSchema,
  "foo.v1.ServerMessage": ServerMessageSchema,
};
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const hex = (data: Uint8Array) => Buffer.from(data).toString("hex");

/** What a new reader makes of `wire`, fed in pieces of `step` bytes. */
function read(wire: Uint8Array, step: number) {
  const frames: { type: number; channel: number; payload: string }[] = [];
  const reader = new FrameReader((type, channel, payload) => frames.push({ type, channel, payload: hex(payload) }));
  let error: string | undefined;
  try {
    for (let at = 0; at < wire.length; at += step) reader.push(wire.slice(at, at + step));
  } catch (e) {
    error = (e as { code?: string }).code ?? String(e);
  }
  return { frames, error };
}

describe.each(cases)("$name", (c) => {
  const expected = {
    frames: c.frames.map((f) => ({ type: KINDS[f.kind], channel: f.channel, payload: f.payload })),
    error: c.error,
  };

  it("is read whole and a byte at a time", () => {
    expect(read(bytes(c.hex), Infinity)).toEqual(expected);
    expect(read(bytes(c.hex), 1)).toEqual(expected);
  });

  it("holds the messages it says", () => {
    for (const f of c.frames) {
      if (!f.message) continue;
      const schema = SCHEMAS[f.message.type]!;
      expect(toJson(schema, fromBinary(schema, bytes(f.payload)))).toEqual(f.message.json);
    }
  });

  it.runIf(c.canonical)("is what encoding gives", () => {
    const wire = c.frames.map((f) => hex(encodeFrame(KINDS[f.kind]!, f.channel, bytes(f.payload))));
    expect(wire.join("")).toBe(c.hex);
  });
});

it("rejects a 1 MiB + 1 frame before its bytes arrive", () => {
  const reader = new FrameReader(() => {});
  expect(() => reader.push(bytes("818040"))).toThrow(/frame_too_large/);
});

it("takes a frame of exactly 1 MiB in many pieces", () => {
  const payload = new Uint8Array((1 << 20) - 2).fill(7);
  const wire = encodeFrame(2, 1, payload);
  let got = 0;
  const reader = new FrameReader((_, __, p) => (got = p.length));
  for (let at = 0; at < wire.length; at += 65536) reader.push(wire.subarray(at, at + 65536));
  expect(got).toBe(payload.length);
});

it("hands over an uncompressed payload without copying it", () => {
  const wire = encodeFrame(2, 1, new Uint8Array([1, 2, 3]));
  let got: Uint8Array | undefined;
  new FrameReader((_, __, p) => (got = p)).push(wire);
  expect(got!.buffer).toBe(wire.buffer);
});

it("skips unknown types", () => {
  const wire = new Uint8Array([...encodeFrame(9, 1, new Uint8Array([1])), ...encodeFrame(3, 1, new Uint8Array([2]))]);
  expect(read(wire, Infinity)).toEqual({ frames: [{ type: 3, channel: 1, payload: "02" }], error: undefined });
});

/** A compressed output frame: one raw block of 3 bytes, declaring `size`. */
const declaring = (size: number) => bytes(`0e820128b52ffd20${size.toString(16).padStart(2, "0")}190000616263`);

it("takes a zstd frame that is the size it declares", () => {
  expect(read(declaring(3), Infinity)).toEqual({ frames: [{ type: 2, channel: 1, payload: "616263" }], error: undefined });
});
it("rejects a zstd frame longer than it declares", () => {
  expect(read(declaring(2), Infinity).error).toBe("bad_zstd");
});
it("rejects a zstd frame shorter than it declares", () => {
  expect(read(declaring(5), Infinity).error).toBe("bad_zstd");
});

it("reads a zstd frame of many blocks", () => {
  const payload = new Uint8Array(1 << 20);
  for (let i = 0; i < payload.length; i++) payload[i] = (i % 251) ^ (i >> 12);
  const packed = zstdCompressSync(payload);
  const head = encodeFrame(2, 1, packed);
  head[head.length - packed.length - 2] = 0x82;
  let got: Uint8Array | undefined;
  new FrameReader((_, __, p) => (got = p)).push(head);
  expect(Buffer.compare(got!, payload)).toBe(0);
});
