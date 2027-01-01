// One pane's stream: attaching, replaying or restoring its screen, acknowledging
// what the terminal has processed, and its size (docs/protocol.md).
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { type Attached, Attached_Mode, AttachSchema, DetachSchema, FocusSchema, ResizeSchema } from "./gen/foo_pb.ts";
import type { TerminalSize, TerminalView } from "./term/view.ts";
import { type FooClient, FooError } from "./wire/client.ts";
import { concat } from "./wire/zstd.ts";

export class PaneStream {
  readonly state = signal<"attaching" | "live" | "offline" | "ended">("attaching");

  /** Where the attachment was asked for; undefined while detached. */
  private client?: FooClient;
  /** Between `attached` and the next attach: output belongs to the screen. */
  private streaming = false;
  /** Counts attach requests, so that one still waiting can be dropped. */
  private asked = 0;
  /** Counts `attached`: what an older one started is ignored. */
  private generation = 0;
  /** The position after what the view has processed: `have_seq`. */
  private seq?: bigint;
  /** The position after what has arrived. */
  private end = 0n;
  /** A snapshot on its way. */
  private parts?: Uint8Array[];
  /** What the server was last told fits, for this attachment. */
  private sent?: TerminalSize;
  /** Sizes told to the server that it has not said back, oldest first. */
  private unechoed: string[] = [];
  /** Whether the server takes this page for the one in use. */
  private active = false;
  private frame = 0;
  private disposed = false;
  /** Keeps what is handed to the view in order. */
  private queue = Promise.resolve();
  /** The last write has been processed. */
  private written = Promise.resolve();

  constructor(
    readonly pane: number,
    private readonly view: TerminalView,
  ) {}

  size(): TerminalSize {
    return this.view.size();
  }

  focus(): void {
    this.view.focus();
  }

  /** Asks for the pane, from where the view is once it has processed what it holds. */
  attach(client: FooClient): void {
    this.stop();
    const ask = this.asked;
    this.state.value = "attaching";
    this.then(async () => {
      await this.written;
      if (ask !== this.asked) return;
      const size = this.view.size();
      this.client = client;
      this.tell(size);
      const value = create(AttachSchema, { pane: this.pane, ...size, haveSeq: this.seq });
      client.request({ case: "attach", value }).catch((error: unknown) => {
        if (error instanceof FooError && error.code === "no_such_pane") this.ended();
      });
    });
  }

  detach(): void {
    this.client?.request({ case: "detach", value: create(DetachSchema, { pane: this.pane }) }).catch(() => {});
    this.stop();
  }

  /** The connection is gone; the screen stays. */
  offline(): void {
    this.stop();
    this.state.value = "offline";
  }

  ended(): void {
    this.stop();
    this.state.value = "ended";
  }

  attached({ mode, startSeq, cols, rows }: Attached): void {
    if (!this.client) return;
    this.generation++;
    this.streaming = true;
    const replay = mode === Attached_Mode.REPLAY;
    this.parts = replay ? undefined : [];
    this.seq = replay ? startSeq : undefined;
    this.end = startSeq;
    if (replay) this.state.value = "live";
    this.resized(cols, rows);
  }

  output(bytes: Uint8Array): void {
    if (!this.streaming || this.parts) return;
    const generation = this.generation;
    const end = (this.end += BigInt(bytes.length));
    this.then(() => {
      this.written = this.view.write(bytes).then(() => {
        if (generation !== this.generation) return;
        this.seq = end;
        if (this.streaming) this.client?.consumed(this.pane, end, bytes.length);
      });
    });
  }

  /** An empty one ends it. */
  snapshot(bytes: Uint8Array): void {
    if (!this.streaming || !this.parts) return;
    if (bytes.length) return void this.parts.push(bytes);
    const screen = concat(this.parts, this.parts.reduce((total, part) => total + part.length, 0));
    this.parts = undefined;
    const generation = this.generation;
    const start = this.end;
    this.then(async () => {
      await this.written;
      this.written = this.view.restore(screen).then(() => {
        if (generation !== this.generation) return;
        this.seq = start;
        if (!this.streaming) return;
        this.client?.consumed(this.pane, start, 0);
        this.state.value = "live";
      });
    });
  }

  /** The pane's size, which the terminal takes whether or not it fits. */
  resized(cols: number, rows: number): void {
    // One of ours coming back, maybe behind what we have told since. Else it is
    // not ours, and another client is in use.
    const echo = this.unechoed.indexOf(`${cols}x${rows}`);
    if (echo >= 0) this.unechoed.splice(0, echo + 1);
    else if (cols !== this.sent?.cols || rows !== this.sent.rows) this.active = false;
    this.then(async () => {
      await this.written;
      this.view.setSize(cols, rows);
    });
  }

  /** The terminal gained or lost the focus. A report of it never takes the pane. */
  focused(focused: boolean, report?: Uint8Array): void {
    if (focused) this.activate();
    // The server takes any input for use of the page.
    if (report && this.active) this.client?.input(this.pane, report);
  }

  input(bytes: Uint8Array): void {
    if (!this.client) return;
    this.activate();
    this.client.input(this.pane, bytes);
  }

  /** The person is here: makes this page the one in use. */
  activate(): void {
    if (!this.client) return;
    if (!this.active) {
      this.active = true;
      this.client.request({ case: "focus", value: create(FocusSchema, { pane: this.pane }) }).catch(() => {});
    }
    this.fit();
  }

  /** The person has looked elsewhere: another client may take over. */
  away(): void {
    this.active = false;
  }

  /** Tells the server what fits, once a frame at most, if that changed. */
  fit(): void {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      const size = this.view.size();
      if (!this.client || (size.cols === this.sent?.cols && size.rows === this.sent.rows)) return;
      this.tell(size);
      this.client.request({ case: "resize", value: create(ResizeSchema, { pane: this.pane, ...size }) }).catch(() => {});
    });
  }

  /** The server takes whoever tells it a size for the one in use. */
  private tell(size: TerminalSize): void {
    this.sent = size;
    this.unechoed.push(`${size.cols}x${size.rows}`);
    this.active = true;
  }

  dispose(): void {
    this.detach();
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.view.dispose();
  }

  private stop(): void {
    this.asked++;
    this.client = undefined;
    this.streaming = false;
    this.parts = undefined;
    this.sent = undefined;
    this.unechoed = [];
    this.active = false;
  }

  private then(step: () => void | Promise<void>): void {
    this.queue = this.queue.then(() => (this.disposed ? undefined : step())).catch((error: unknown) => console.error(error));
  }
}
