import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Attached_Mode } from "./gen/foo_pb.ts";
import { PaneStream } from "./pane.ts";
import { connection, FakeView } from "./testing.ts";
import type { ClientEvents, FooClient } from "./wire/client.ts";

let frames: (() => void)[];
beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => vi.unstubAllGlobals());
const frame = () => frames.splice(0).forEach((f) => f());

function pane() {
  const view = new FakeView();
  const stream = new PaneStream(3, view);
  const events: ClientEvents = {
    attached: (a, id) => stream.attached(a, id),
    output: (_, bytes) => stream.output(bytes),
    snapshot: (_, bytes) => stream.snapshot(bytes),
  };
  /** A new connection, with the attach the stream sends on it. */
  const connect = async () => {
    const server = connection(events);
    stream.attach(server.client);
    await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
    const attach = server.all("attach")[0]!;
    const attached = (mode: Attached_Mode, startSeq: bigint, id = attach.id, cols = 80, rows = 24, endSeq?: bigint) =>
      server.say({ case: "attached", value: { pane: 3, mode, startSeq, cols, rows, endSeq } }, id);
    return { ...server, attach, attached };
  };
  return { view, stream, connect };
}
const acks = (server: { all(kind: "ack"): { seq: bigint }[] }) => server.all("ack").map((a) => a.seq);

it("replays from where it stopped", async () => {
  const { view, stream, connect } = pane();
  const first = await connect();
  expect(first.attach).toMatchObject({ pane: 3, cols: 80, rows: 24, widthPx: 640, heightPx: 408 });
  expect(first.attach.haveSeq).toBeUndefined();
  first.attached(Attached_Mode.SCREEN_TEXT, 100n);
  first.snapshot(3, "screen ");
  first.snapshot(3, "");
  await vi.waitFor(() => expect(stream.state.value).toBe("live"));
  expect(acks(first)).toEqual([100n]);

  view.auto = false;
  first.output(3, "abc");
  first.output(3, "de");
  await vi.waitFor(() => expect(view.log).toContain("write de"));
  // The connection drops with both writes still queued.
  stream.offline();
  expect(stream.state.value).toBe("offline");
  const second = connection({ attached: (a, id) => stream.attached(a, id), output: (_, b) => stream.output(b) });
  stream.attach(second.client);
  await new Promise((r) => setImmediate(r));
  expect(second.all("attach")).toEqual([]);
  view.process();
  await vi.waitFor(() => expect(second.all("attach")).toHaveLength(1));
  expect(second.all("attach")[0]!.haveSeq).toBe(105n);

  view.auto = true;
  // Output of the old attachment is not the screen's: the replay brings it.
  second.output(3, "stray");
  second.say({ case: "attached", value: { pane: 3, mode: Attached_Mode.REPLAY, startSeq: 105n, cols: 80, rows: 24 } });
  second.output(3, "fg");
  await vi.waitFor(() => expect(view.screen).toBe("screen abcdefg"));
  expect(stream.state.value).toBe("live");
});

it("starts over when a restore was cut off", async () => {
  const { view, stream, connect } = pane();
  const first = await connect();
  first.attached(Attached_Mode.SCREEN_TEXT, 100n);
  first.snapshot(3, "half a ");
  stream.offline();

  const second = await connect();
  expect(second.attach.haveSeq).toBeUndefined();
  second.attached(Attached_Mode.SCREEN_TEXT, 200n);
  second.snapshot(3, "whole ");
  second.snapshot(3, "screen");
  second.snapshot(3, "");
  await vi.waitFor(() => expect(view.screen).toBe("whole screen"));
  expect(view.log.filter((l) => l.startsWith("restore"))).toEqual(["restore whole screen"]);
});

it("output that arrives during a restore follows it", async () => {
  const { view, connect } = pane();
  const server = await connect();
  view.auto = false;
  server.attached(Attached_Mode.SCREEN_TEXT, 10n);
  server.snapshot(3, "screen");
  server.snapshot(3, "");
  server.output(3, " more");
  await vi.waitFor(() => expect(view.log).toContain("write  more"));
  expect(acks(server)).toEqual([]);
  view.process();
  expect(view.screen).toBe("screen more");
  // The snapshot's end is acknowledged at once, although it counts no bytes.
  await vi.waitFor(() => expect(acks(server)).toEqual([10n]));
});

it("a restart from the server replaces the screen", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n);
  view.auto = false;
  server.output(3, "old");
  await vi.waitFor(() => expect(view.log).toContain("write old"));
  // The server dropped the backlog.
  server.attached(Attached_Mode.SCREEN_TEXT, 5_000_000n, 0);
  server.snapshot(3, "now");
  server.snapshot(3, "");
  view.process();
  await vi.waitFor(() => expect(view.log).toContain("restore now"));
  view.process();
  await vi.waitFor(() => expect(view.screen).toBe("now"));
  await vi.waitFor(() => expect(acks(server)).toEqual([5_000_000n]));

  // What the dropped stream had queued counts for nothing.
  stream.offline();
  expect((await connect()).attach.haveSeq).toBe(5_000_000n);
});

it("resizes stay in order with output", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n);
  await vi.waitFor(() => expect(view.log).toEqual(["size 80x24"]));
  view.auto = false;
  view.log = [];
  server.output(3, "before");
  stream.resized(100, 30);
  server.output(3, "after");
  await vi.waitFor(() => expect(view.log).toEqual(["write before"]));
  view.process();
  await vi.waitFor(() => expect(view.log).toEqual(["write before", "done before", "size 100x30", "write after"]));
});

it("sends focus and its size only when it has to", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n);
  const types = () => server.sent.slice(1).map((m) => ("input" in m ? m.input : m.body.case));

  // Attaching made this page the one in use.
  stream.input(new TextEncoder().encode("a"));
  stream.activate();
  frame();
  expect(types()).toEqual(["a"]);

  // Several layout changes in a frame are one resize, and none if nothing changed.
  stream.fit();
  frame();
  view.fits = { ...view.fits, cols: 90 };
  stream.fit();
  view.fits = { ...view.fits, cols: 100 };
  stream.fit();
  expect(frames).toHaveLength(1);
  frame();
  expect(server.all("resize")).toMatchObject([{ pane: 3, cols: 100, rows: 24 }]);

  // Our own size coming back changes nothing; another client's does.
  stream.resized(100, 24);
  stream.input(new TextEncoder().encode("b"));
  stream.resized(40, 10);
  stream.input(new TextEncoder().encode("c"));
  stream.input(new TextEncoder().encode("d"));
  stream.away();
  stream.activate();
  expect(types()).toEqual(["a", "resize", "b", "focus", "c", "d", "focus"]);
});

it("a size of its own that is behind the latest does not make it another's", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  const resize = (cols: number) => {
    view.fits = { ...view.fits, cols };
    stream.fit();
    frame();
  };
  // The layout changed twice before the server answered the attach.
  resize(90);
  resize(100);
  server.attached(Attached_Mode.REPLAY, 0n);
  stream.resized(90, 24);
  stream.activate();
  stream.resized(100, 24);
  stream.activate();
  expect(server.all("focus")).toEqual([]);
  // A size this page has seen come back, and then another client's.
  stream.resized(90, 24);
  stream.activate();
  expect(server.all("focus")).toHaveLength(1);
});

it("forwards a focus report only while this page is the one in use", async () => {
  const { stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n);
  const report = new TextEncoder().encode("\x1b[O");
  const inputs = () => server.sent.flatMap((m) => ("input" in m ? [m.input] : []));
  stream.focused(false, report);
  stream.away();
  stream.focused(false, report);
  expect(inputs()).toEqual(["\x1b[O"]);
  expect(server.all("focus")).toEqual([]);
  // The person coming back takes the pane; then the program is told.
  stream.focused(true, new TextEncoder().encode("\x1b[I"));
  expect(server.sent.slice(2).map((m) => ("input" in m ? m.input : m.body.case))).toEqual(["focus", "\x1b[I"]);
});

it("another's size is not taken for one this page told earlier", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n);
  stream.resized(80, 24);
  const resize = (cols: number) => {
    view.fits = { ...view.fits, cols };
    stream.activate();
    frame();
  };
  stream.resized(90, 24);
  resize(90);
  stream.resized(100, 24);
  resize(100);
  stream.resized(90, 24);
  const before = server.all("focus").length;
  stream.activate();
  expect(server.all("focus")).toHaveLength(before + 1);
});

it("a replay from an older size, then our own, leaves this page the one in use", async () => {
  const { stream, connect } = pane();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n, undefined, 60, 20);
  stream.resized(70, 22);
  stream.resized(80, 24);
  stream.activate();
  expect(server.all("focus")).toEqual([]);
});

const FOCUSED = "\x1b[I";
const inputs = (server: { sent: object[] }) => server.sent.flatMap((m) => ("input" in m ? [m.input] : []));
/** A stream whose view says the program wants to hear of the focus. */
function listening() {
  const made = pane();
  made.view.report = new TextEncoder().encode(FOCUSED);
  /** Attached by replaying from 0 to `end`. */
  const replay = async (end?: bigint) => {
    const server = await made.connect();
    server.attached(Attached_Mode.REPLAY, 0n, undefined, 80, 24, end);
    return server;
  };
  /** Once the view has done all it was given. */
  const settled = async () => {
    await made.view.write(new Uint8Array());
    await new Promise((done) => setTimeout(done));
  };
  return { ...made, replay, settled };
}

it("tells the program of the focus once, after the last part of a replay", async () => {
  const { view, replay } = listening();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  view.auto = false;
  const server = await replay(9n);
  for (const part of ["one", "two"]) {
    server.output(3, part);
    await vi.advanceTimersByTimeAsync(60_000);
    view.process();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inputs(server)).toEqual([]);
  }
  server.output(3, "end");
  await vi.advanceTimersByTimeAsync(0);
  expect(inputs(server)).toEqual([]);
  view.process();
  await vi.advanceTimersByTimeAsync(0);
  expect(inputs(server)).toEqual([FOCUSED]);
  server.output(3, "more");
  await vi.advanceTimersByTimeAsync(0);
  view.process();
  await vi.advanceTimersByTimeAsync(0);
  expect(inputs(server)).toEqual([FOCUSED]);
  vi.useRealTimers();
});

it.each([
  ["nothing was missed", 0n],
  ["the server is older and says no end", undefined],
])("tells it at once when %s", async (_, end) => {
  const { replay } = listening();
  const server = await replay(end);
  await vi.waitFor(() => expect(inputs(server)).toEqual([FOCUSED]));
});

it("says nothing when the connection is lost, or asked again, before the replay ends", async () => {
  const { stream, replay, settled } = listening();
  const first = await replay(9n);
  first.output(3, "one");
  stream.offline();
  await settled();
  const second = await replay(9n);
  second.output(3, "one");
  const third = await replay(9n);
  await settled();
  expect([...inputs(first), ...inputs(second), ...inputs(third)]).toEqual([]);
});

it("waits for its own size where that follows the replayed output", async () => {
  const { stream, connect, settled } = listening();
  const server = await connect();
  server.attached(Attached_Mode.REPLAY, 0n, undefined, 60, 20, 3n);
  server.output(3, "one");
  await settled();
  expect(inputs(server)).toEqual([]);
  stream.resized(80, 24);
  await settled();
  expect(inputs(server)).toEqual([FOCUSED]);
});

it("detaches, and closes its terminal, when it is done with", async () => {
  const { view, stream, connect } = pane();
  const server = await connect();
  stream.dispose();
  expect(server.all("detach")).toMatchObject([{ pane: 3 }]);
  expect(view.disposed).toBe(true);
  stream.input(new TextEncoder().encode("a"));
  expect(server.sent).toHaveLength(2);
});

const replay = (startSeq: bigint) => ({ case: "attached" as const, value: { pane: 3, mode: Attached_Mode.REPLAY, startSeq, cols: 80, rows: 24 } });

it.each([
  ["a second attach overtakes the first", (stream: PaneStream, client: FooClient) => stream.attach(client)],
  ["it leaves and returns within a round trip", (stream: PaneStream, client: FooClient) => (stream.detach(), stream.attach(client))],
])("writes a replay once when %s", async (_, again) => {
  const view = new FakeView();
  const stream = new PaneStream(3, view);
  const server = connection({ attached: (a, id) => stream.attached(a, id), output: (__, bytes) => stream.output(bytes) });
  stream.attach(server.client);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  again(stream, server.client);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(2));
  const [first, second] = server.all("attach");
  server.say(replay(0n), first!.id);
  server.output(3, "old");
  // A restart of the server's own, of the attachment before.
  server.say(replay(0n), 0);
  server.output(3, "old");
  server.say(replay(0n), second!.id);
  server.output(3, "new");
  await vi.waitFor(() => expect(view.screen).toBe("new"));
  expect(view.log.filter((line) => line.startsWith("write"))).toEqual(["write new"]);
  // Once answered, the server's own counts again.
  server.say(replay(3n), 0);
  server.output(3, " more");
  await vi.waitFor(() => expect(view.screen).toBe("new more"));
});

it("refuses a secret as offline when the connection drops before it can be sent", async () => {
  const stream = new PaneStream(3, new FakeView());
  const server = connection({});
  stream.may = () => false;
  stream.attach(server.client);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  const sent = stream.secret(new Uint8Array([1]))!;
  stream.offline();
  await expect(sent).rejects.toMatchObject({ code: "offline" });
  expect(server.all("sendSecret")).toEqual([]);
});
