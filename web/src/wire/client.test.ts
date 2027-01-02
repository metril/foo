import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { toBinary } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttachSchema, Attached_Mode, ClientMessageSchema, type ClientMessage, HelloSchema, ListSchema,
  ServerMessageSchema,
} from "../gen/foo_pb.ts";
import { FooClient, FooError, type ClientEvents } from "./client.ts";
import { encodeFrame, FrameReader } from "./frames.ts";

const KiB = 1024;

function setup(events: ClientEvents = {}) {
  const sent: ClientMessage[] = [];
  const input: Uint8Array[] = [];
  const reader = new FrameReader((type, _, payload) => {
    if (type === 1) sent.push(fromBinary(ClientMessageSchema, payload));
    else input.push(payload.slice());
  });
  const client = new FooClient((bytes) => reader.push(bytes), events);
  const serve = (message: MessageInitShape<typeof ServerMessageSchema>) =>
    client.receive(encodeFrame(1, 0, toBinary(ServerMessageSchema, create(ServerMessageSchema, message))));
  return { client, sent, input, serve };
}
const acks = (sent: ClientMessage[]) =>
  sent.flatMap((m) => (m.body.case === "ack" ? [[m.body.value.pane, m.body.value.seq]] : []));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("acks after 256 KiB, and the rest after 500 ms, and nothing when idle", () => {
  const { client, sent } = setup();
  client.consumed(1, 100n * 1024n, 100 * KiB);
  client.consumed(1, 255n * 1024n, 155 * KiB);
  expect(sent).toEqual([]);
  client.consumed(1, 256n * 1024n, KiB);
  expect(acks(sent)).toEqual([[1, 256n * 1024n]]);

  client.consumed(1, 300n, 10);
  client.consumed(1, 310n, 10);
  vi.advanceTimersByTime(499);
  expect(sent).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(acks(sent).at(-1)).toEqual([1, 310n]);

  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(3_600_000);
  expect(sent).toHaveLength(2);
});

it("acks the end of a snapshot at once", () => {
  const { client, sent } = setup();
  client.consumed(2, 40n, 0);
  expect(acks(sent)).toEqual([[2, 40n]]);
});

it("forgets what a pane owed when it is attached again or detached", () => {
  const { client, sent, serve } = setup();
  client.consumed(1, 10n, 10);
  serve({ body: { case: "attached", value: { pane: 1, startSeq: 50n, mode: Attached_Mode.SNAPSHOT } } });
  client.consumed(2, 10n, 10);
  void client.request({ case: "detach", value: { $typeName: "foo.v1.Detach", pane: 2 } }).catch(() => {});
  vi.advanceTimersByTime(1000);
  expect(acks(sent)).toEqual([]);
});

it("works with a version 1 server", async () => {
  const attached = vi.fn();
  const list = vi.fn();
  const { client, sent, serve } = setup({ attached, list });
  expect(client.version).toBe(0);
  const hello = client.request({ case: "hello", value: create(HelloSchema, { minVersion: 1, maxVersion: 2 }) });
  serve({ id: sent[0]!.id, body: { case: "helloReply", value: { version: 1 } } });
  await expect(hello).resolves.toMatchObject({ case: "helloReply" });
  expect(client.version).toBe(1);

  const panes = client.request({ case: "list", value: create(ListSchema) });
  serve({ id: sent[1]!.id, body: { case: "listReply", value: { panes: [{ pane: 3, name: "build" }] } } });
  await expect(panes).resolves.toMatchObject({ value: { panes: [{ pane: 3, asksSecret: false }] } });
  expect(list).toHaveBeenCalledOnce();

  const attach = client.request({ case: "attach", value: create(AttachSchema, { pane: 3 }) });
  serve({ id: sent[2]!.id, body: { case: "attached", value: { pane: 3, mode: Attached_Mode.SCREEN_TEXT } } });
  // Before the promise: the output that follows is for the new attachment.
  expect(attached).toHaveBeenCalledOnce();
  await expect(attach).resolves.toMatchObject({ case: "attached" });
});

it("keeps the instance and hands over the whole list of version 3", async () => {
  const list = vi.fn();
  const { client, sent, serve } = setup({ list });
  void client.request({ case: "hello", value: create(HelloSchema, { minVersion: 1, maxVersion: 3 }) });
  serve({ id: sent[0]!.id, body: { case: "helloReply", value: { version: 3, instance: "abc", home: "/srv/people/ann" } } });
  expect([client.version, client.instance, client.home]).toEqual([3, "abc", "/srv/people/ann"]);
  void client.request({ case: "list", value: create(ListSchema) });
  serve({ id: sent[1]!.id, body: { case: "listReply", value: { sessions: [{ session: 1 }], nowMs: 5n } } });
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ nowMs: 5n, sessions: [expect.objectContaining({ session: 1 })] }));
});

it("hands over output, snapshots, events, policy requests and errors with id 0", () => {
  const events = { output: vi.fn(), snapshot: vi.fn(), event: vi.fn(), policy: vi.fn(), error: vi.fn() };
  const { client, sent, serve } = setup(events);
  client.receive(encodeFrame(2, 3, new Uint8Array([1])));
  client.receive(encodeFrame(4, 3, new Uint8Array()));
  serve({ body: { case: "event", value: { pane: 3, kind: { case: "exited", value: 1 } } } });
  serve({ id: 9, body: { case: "policyRequest", value: { pane: 3, category: "clipboard_write", detail: "x" } } });
  serve({ body: { case: "error", value: { code: "screen_reset", message: "m" } } });
  expect(events.output).toHaveBeenCalledWith(3, new Uint8Array([1]));
  expect(events.snapshot).toHaveBeenCalledWith(3, new Uint8Array());
  expect(events.event).toHaveBeenCalledWith(expect.objectContaining({ pane: 3 }));
  expect(events.policy).toHaveBeenCalledWith(9, expect.objectContaining({ category: "clipboard_write" }));
  expect(events.error).toHaveBeenCalledWith(expect.objectContaining({ code: "screen_reset" }));

  client.reply(9, true);
  expect(sent.at(-1)).toMatchObject({ id: 9, body: { case: "policyReply", value: { allow: true } } });
});

it("rejects a request the server refuses", async () => {
  const { client, sent, serve } = setup();
  const attach = client.request({ case: "attach", value: create(AttachSchema, { pane: 7 }) });
  serve({ id: sent[0]!.id, body: { case: "error", value: { code: "no_such_pane" } } });
  await expect(attach).rejects.toEqual(expect.objectContaining({ code: "no_such_pane" }));
});

it("splits input at 64 KiB", () => {
  const { client, input } = setup();
  client.input(1, new Uint8Array(64 * KiB * 2 + 5));
  expect(input.map((p) => p.length)).toEqual([64 * KiB, 64 * KiB, 5]);
});

it("sends nothing once closed", () => {
  const { client, sent, input } = setup();
  client.close();
  client.input(1, new Uint8Array([1]));
  client.reply(1, true);
  expect([sent, input]).toEqual([[], []]);
});

describe("close", () => {
  it("rejects waiting requests when closed", async () => {
    const { client, sent } = setup();
    const waiting = client.request({ case: "list", value: create(ListSchema) });
    client.consumed(1, 5n, 5);
    client.close();
    await expect(waiting).rejects.toBeInstanceOf(FooError);
    await expect(client.request({ case: "list", value: create(ListSchema) })).rejects.toMatchObject({ code: "closed" });
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
  });
});
