// One pane's stream: attaching, replaying or restoring its screen, acknowledging
// what the terminal has processed, and its size (docs/protocol.md).
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { type Attached, Attached_Mode, AttachSchema, DetachSchema, FocusSchema, ResizeSchema, SendSecretSchema } from "./gen/foo_pb.ts";
import type { TerminalSize, TerminalView } from "./term/view.ts";
import { type FooClient, FooError } from "./wire/client.ts";
import { concat } from "./wire/zstd.ts";

/** How soon after what was typed a program's end is taken to be what it asked for. */
const EXIT_MS = 2_000;
/** Keys that may also end a program that takes keys for commands: q, Q, Z, F10, Ctrl+X and Ctrl+Q. */
const ALTERNATE_ENDS = new Set(["q", "Q", "Z", "\x1b[21~", "\x18", "\x11"]);

export class PaneStream {
  readonly state = signal<"attaching" | "live" | "offline" | "ended">("attaching");

  /** The password field is open. */
  readonly field = signal(false);
  /** The password field keeps the keyboard: the pane stays on screen. */
  holding = false;
  /** Whether a layout change has to leave the pane where it is. */
  keeps = () => this.holding;
  /** Whether this page is in use: only then does it set the pane's size. */
  may = () => true;
  /** Whether a size has to wait: what fits is still changing. */
  waits = () => false;
  /** Called when another client's size comes to apply. */
  foreign = () => {};
  /** Whether the keyboard is the pane's: its terminal's, or its password field's. */
  typedInto = () => this.hasKeyboard();
  /**
   * When the last key typed may have asked the program to end: Return, Ctrl+C
   * or Ctrl+D, or on the alternate screen one of `ALTERNATE_ENDS`. 0 after any
   * other, as text goes on in an editor: to miss one costs a Return, and to
   * guess one would run what is typed in a neighbour's program.
   */
  private submitted = 0;
  /** Whether the program's end may well be the person's doing, as by `exit`. */
  endedHere = () => Date.now() - this.submitted < EXIT_MS;
  /** Called when the password field closes. */
  released?: () => void;
  /** Called when the pane comes to ask for a password, before a field is made. */
  prompted?: () => void;

  /** Where the attachment was asked for; undefined while detached. */
  private client?: FooClient;
  /** The newest attach request, until it is answered. */
  private awaited = 0;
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
  /** Attached to read, which takes no size: see `claim`. */
  private readOnly = false;
  /** The server may hold another size than fits here. */
  private stale = false;
  /** The size the server last said the pane has. */
  private host?: { cols: number; rows: number };
  /** Attaching to write, and what was typed meanwhile. */
  private upgrading = false;
  private typed: Uint8Array[] = [];
  /** Whether the server takes this page for the one in use. */
  private active = false;
  /** Earlier sizes told, whose echoes may still be on their way. */
  private unechoed: string[] = [];
  /** The program has yet to hear that the focus is here, if it is. */
  private owed = false;
  /** The view has caught up with what the server held when it attached. */
  private current = false;
  /** Where that ends, while a replay is under way. */
  private replayEnd?: bigint;
  private first = false;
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

  /** Attached or asked for, so that input is taken. */
  get ready(): boolean {
    return this.client !== undefined;
  }

  paste(text: string): void {
    this.view.paste(text);
  }

  hasKeyboard(): boolean {
    return this.view.hasKeyboard();
  }

  cursor(): ReturnType<TerminalView["cursor"]> {
    return this.view.cursor();
  }

  /** Answers the pane's password prompt; undefined with no connection. */
  secret(value: Uint8Array): Promise<unknown> | undefined {
    if (this.readOnly && !this.upgrading) this.upgrade();
    // Once the attachment to write is asked for.
    if (this.upgrading) return this.queue.then(() => this.secret(value) ?? Promise.reject(new FooError("offline")));
    if (!this.client) return;
    // The server makes the sender the active client.
    this.activate();
    return this.client.request({ case: "sendSecret", value: create(SendSecretSchema, { pane: this.pane, value }) });
  }

  /**
   * Asks for the pane, from where the view is once it has processed what it
   * holds; `first` if it goes before the others. A page not in use asks to read
   * it only, which leaves its size alone.
   */
  attach(client: FooClient, first = false, write = this.may()): void {
    this.stop();
    this.first = first;
    const ask = this.asked;
    this.state.value = "attaching";
    this.then(async () => {
      await this.written;
      if (ask !== this.asked) return;
      const size = this.view.size();
      this.client = client;
      this.readOnly = !write;
      this.stale = !write;
      if (write) this.tell(size);
      this.owed = true;
      const value = create(AttachSchema, { pane: this.pane, ...size, haveSeq: this.seq, readOnly: !write });
      client.request({ case: "attach", value }).catch((error: unknown) => {
        if (error instanceof FooError && error.code === "no_such_pane") this.ended();
      });
      this.awaited = client.requested;
      if (this.first) this.tellServer();
      this.upgrading = false;
      for (const bytes of this.typed.splice(0)) this.input(bytes);
    });
  }

  private upgrade(): void {
    if (!this.client) return;
    // The screen stays, and goes on taking what the person does.
    const state = this.state.peek();
    this.attach(this.client, false, true);
    this.state.value = state;
    this.upgrading = true;
  }

  /** The page came into use: the pane takes the size that fits here. */
  claim(): void {
    if (!this.client || !this.stale || !this.may()) return;
    if (this.readOnly) return this.upgrade();
    this.stale = false;
    const size = this.view.size();
    const differs = (other?: { cols: number; rows: number }) => other && (size.cols !== other.cols || size.rows !== other.rows);
    if (differs(this.sent) || differs(this.host)) this.resize(size);
  }

  private resize(size: TerminalSize): void {
    this.tell(size);
    this.client!.request({ case: "resize", value: create(ResizeSchema, { pane: this.pane, ...size }) }).catch(() => {});
  }

  /**
   * The pane is the focused one of several, which the server serves first.
   * Not said while another's size applies, as saying so would take that over.
   */
  prefer(): void {
    // Not asked for yet: it is said with the attachment.
    if (!this.client) this.first = true;
    else if (this.active && this.may()) this.tellServer();
  }

  private tellServer(): void {
    this.client?.request({ case: "focus", value: create(FocusSchema, { pane: this.pane }) }).catch(() => {});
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

  attached({ mode, startSeq, cols, rows, endSeq }: Attached, id: number): void {
    // Anything before the newest attach is answered is of an attachment given
    // up, whose output would be written twice; after that, 0 is the server's own.
    if (!this.client || id !== this.awaited) return;
    this.awaited = 0;
    this.generation++;
    this.streaming = true;
    const replay = mode === Attached_Mode.REPLAY;
    this.parts = replay ? undefined : [];
    this.seq = replay ? startSeq : undefined;
    this.end = startSeq;
    this.current = false;
    // An older server does not say where it ends.
    this.replayEnd = replay ? (endSeq ?? startSeq) : undefined;
    if (replay) this.state.value = "live";
    this.resized(cols, rows);
    // There may be nothing to replay.
    const generation = this.generation;
    if (replay) this.then(() => this.written.then(() => void (generation === this.generation && this.caughtUp())));
  }

  output(bytes: Uint8Array): void {
    if (!this.streaming || this.parts) return;
    const generation = this.generation;
    const end = (this.end += BigInt(bytes.length));
    this.then(() => {
      this.written = this.view.write(bytes).then(() => {
        if (generation !== this.generation) return;
        this.seq = end;
        if (!this.streaming) return;
        this.client?.consumed(this.pane, end, bytes.length);
        this.caughtUp();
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
        this.current = true;
        this.tellFocus();
      });
    });
  }

  /** The pane's size, which the terminal takes whether or not it fits. */
  resized(cols: number, rows: number): void {
    // Ours: the last told, or an earlier one on its way back. Any other is
    // another client's, and then no echo is waited for.
    this.host = { cols, rows };
    const echo = this.unechoed.indexOf(`${cols}x${rows}`);
    if (cols === this.sent?.cols && rows === this.sent.rows) {
      this.active = true;
      this.unechoed = [];
    } else if (echo >= 0) this.unechoed.splice(0, echo + 1);
    else {
      this.active = false;
      this.unechoed = [];
      this.stale = true;
      // What a replay says is past.
      if (this.current) this.foreign();
    }
    this.then(async () => {
      await this.written;
      this.view.setSize(cols, rows);
    });
    // Our own size can follow the replayed output.
    this.tellFocus();
  }

  /** The terminal gained or lost the focus. A report of it never takes the pane. */
  focused(focused: boolean, report?: Uint8Array): void {
    if (focused) this.activate();
    // The server takes any input for use of the page.
    if (report) this.report(report);
  }

  private caughtUp(): void {
    if (this.replayEnd === undefined || this.seq === undefined || this.seq < this.replayEnd) return;
    this.replayEnd = undefined;
    this.current = true;
    this.tellFocus();
  }

  /** After a screen or a replay: xterm.js's own report went out before the mode was on, or was dropped. */
  private tellFocus(): void {
    // Not yet while another's size applies, as ours may be on its way.
    if (!this.owed || !this.current || !this.active) return;
    this.owed = false;
    const report = this.view.focusReport();
    if (report) this.report(report);
  }

  private report(bytes: Uint8Array): void {
    if (!this.client || !this.active) return;
    this.owed = false;
    this.client.input(this.pane, bytes);
  }

  /** `report`: not typed, but what the terminal makes of the mouse or answers. */
  input(bytes: Uint8Array, report = false): void {
    if (!report) {
      const ends =
        bytes.at(-1) === 13 ||
        (bytes.length === 1 && (bytes[0] === 3 || bytes[0] === 4)) ||
        (bytes.length <= 5 && this.view.alternate() && ALTERNATE_ENDS.has(String.fromCharCode(...bytes)));
      this.submitted = ends ? Date.now() : 0;
    }
    // Typed at: it has to be attached to write.
    if (this.readOnly && !this.upgrading) this.upgrade();
    if (this.upgrading) return void this.typed.push(bytes);
    if (!this.client) return;
    this.activate();
    this.client.input(this.pane, bytes);
  }

  /** The person is here: makes this page the one in use. */
  activate(): void {
    if (!this.client || this.readOnly || !this.may()) return;
    if (!this.active) {
      this.active = true;
      this.tellServer();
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
      // Detached, as a hidden one is, it is not measured.
      if (!this.client || this.waits()) return;
      // Not in use: noted for when it is.
      if (this.readOnly || !this.may()) return void (this.stale = true);
      const size = this.view.size();
      if (size.cols !== this.sent?.cols || size.rows !== this.sent.rows) this.resize(size);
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
    this.upgrading = false;
    this.typed = [];
    this.readOnly = false;
    this.asked++;
    this.client = undefined;
    this.streaming = false;
    this.awaited = 0;
    this.parts = undefined;
    this.sent = undefined;
    this.unechoed = [];
    this.owed = false;
    this.current = false;
    this.replayEnd = undefined;
    this.active = false;
  }

  private then(step: () => void | Promise<void>): void {
    this.queue = this.queue.then(() => (this.disposed ? undefined : step())).catch((error: unknown) => console.error(error));
  }
}
