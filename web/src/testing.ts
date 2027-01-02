// Fakes for the tests: a terminal, and a client whose server is the test.
import { create, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { type ClientMessage, ClientMessageSchema, ServerMessageSchema } from "./gen/foo_pb.ts";
import type { TerminalView } from "./term/view.ts";
import { type ClientEvents, FooClient } from "./wire/client.ts";
import { CONTROL, encodeFrame, FrameReader, INPUT, OUTPUT, SNAPSHOT } from "./wire/frames.ts";

const text = new TextDecoder();

/** A terminal that processes a write when the test says so, unless `auto`. */
export class FakeView implements TerminalView {
  log: string[] = [];
  screen = "";
  fits = { cols: 80, rows: 24, widthPx: 640, heightPx: 408 };
  auto = true;
  disposed = false;
  private pending: (() => void)[] = [];

  size = () => this.fits;
  setSize(cols: number, rows: number) {
    this.log.push(`size ${cols}x${rows}`);
  }
  write(bytes: Uint8Array) {
    return this.take("write", bytes, false);
  }
  restore(bytes: Uint8Array) {
    return this.take("restore", bytes, true);
  }
  private take(what: string, bytes: Uint8Array, reset: boolean) {
    this.log.push(`${what} ${text.decode(bytes)}`);
    return new Promise<void>((resolve) => {
      const done = () => {
        this.screen = (reset ? "" : this.screen) + text.decode(bytes);
        this.log.push(`done ${text.decode(bytes)}`);
        resolve();
      };
      if (this.auto) queueMicrotask(done);
      else this.pending.push(done);
    });
  }
  process() {
    this.pending.splice(0).forEach((done) => done());
  }
  reset() {
    this.screen = "";
  }
  focus() {
    this.log.push("focus");
  }
  paste(text: string) {
    this.log.push(`paste ${text}`);
  }
  /** Whether the keyboard is in the terminal. */
  keyboard = true;
  hasKeyboard = () => this.keyboard;
  /** The program is on the alternate screen. */
  alt = false;
  alternate = () => this.alt;
  cursor = () => ({ x: 0, y: 0, height: 17 });
  text = () => this.screen;
  /** What `focusReport` answers. */
  report?: Uint8Array;
  focusReport = () => this.report;
  dispose() {
    this.disposed = true;
  }
}

export function connection(on: ClientEvents) {
  /** What the page sent: requests, and input as its text. */
  const sent: (ClientMessage | { input: string; pane: number })[] = [];
  const reader = new FrameReader((type, pane, payload) =>
    sent.push(type === INPUT ? { input: text.decode(payload), pane } : fromBinary(ClientMessageSchema, payload)),
  );
  const client = new FooClient((bytes) => reader.push(bytes.slice()), on);
  /** Attach requests answered, so that a later `attached` is the server's own. */
  const answered = new Set<number>();
  /** As the server does: a pane's `attached` answers its last attach, once. */
  const answering = (body: MessageInitShape<typeof ServerMessageSchema>["body"]) => {
    if (body?.case !== "attached") return 0;
    const asked = sent.findLast((m) => "body" in m && m.body.case === "attach" && m.body.value.pane === body.value!.pane);
    const id = asked && "id" in asked ? asked.id : 0;
    if (answered.has(id)) return 0;
    answered.add(id);
    return id;
  };
  const say = (body: MessageInitShape<typeof ServerMessageSchema>["body"], id = answering(body)) =>
    client.receive(encodeFrame(CONTROL, 0, toBinary(ServerMessageSchema, create(ServerMessageSchema, { id, body }))));
  const bytes = (type: number, pane: number, data: string) =>
    client.receive(encodeFrame(type, pane, new TextEncoder().encode(data)));
  return {
    client,
    sent,
    say,
    output: (pane: number, data: string) => bytes(OUTPUT, pane, data),
    snapshot: (pane: number, data: string) => bytes(SNAPSHOT, pane, data),
    /** The requests of one kind. */
    all<K extends NonNullable<ClientMessage["body"]["case"]>>(kind: K) {
      return sent.flatMap((m) =>
        "body" in m && m.body.case === kind ? [{ id: m.id, ...(m.body.value as Extract<ClientMessage["body"], { case: K }>["value"]) }] : [],
      );
    },
  };
}
