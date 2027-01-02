// The panes' streams, and which of them are attached: exactly those on screen,
// while the page is not parked.
import { signal } from "@preact/signals";
import type { PaneStream } from "./pane.ts";
import type { FooClient } from "./wire/client.ts";

export class Streams {
  private readonly all = signal<ReadonlyMap<number, PaneStream>>(new Map());
  /** The panes on screen. */
  readonly visible = signal<ReadonlySet<number>>(new Set());
  /** Whether this page is in use, and so may set sizes. */
  may = () => true;
  /** Called when another client's size comes to apply to a pane. */
  foreign = () => {};
  /** Called when a password field lets its pane go. */
  released = () => {};

  private client?: FooClient;
  private parked = false;
  private focused = 0;
  /** The focused pane the server was last told of. */
  private told = 0;
  /** Panes whose terminal is laid out, and so can be measured. */
  private readonly placed = new Set<number>();
  private readonly attached = new Set<PaneStream>();
  private queued = false;
  /** The room for the panes is still being changed: no sizes yet. */
  private held = false;

  /** A password field is open on one of them. */
  typing(): boolean {
    return [...this.all.value.values()].some((stream) => stream.field.value);
  }

  of(pane: number): PaneStream | undefined {
    return this.all.peek().get(pane);
  }

  /** From when the pane's terminal is there, on screen. */
  open(stream: PaneStream): void {
    stream.released = () => this.released();
    stream.may = () => this.may();
    stream.waits = () => this.held;
    stream.foreign = () => this.foreign();
    this.all.value = new Map(this.all.peek()).set(stream.pane, stream);
    if (!this.client) stream.offline();
    this.place(stream.pane);
  }

  /** Sizes wait while `held`, and are then told as they have come to be. */
  hold(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    if (!held) for (const stream of this.attached) stream.fit();
  }

  close(stream: PaneStream): void {
    if (this.of(stream.pane) === stream) {
      const all = new Map(this.all.peek());
      all.delete(stream.pane);
      this.placed.delete(stream.pane);
      this.all.value = all;
    }
    this.attached.delete(stream);
    stream.dispose();
  }

  /** The pane's terminal is laid out. */
  place(pane: number): void {
    this.placed.add(pane);
    this.later();
  }

  unplace(pane: number): void {
    this.placed.delete(pane);
  }

  show(visible: ReadonlySet<number>, focused: number): void {
    const held = this.visible.peek();
    if (visible.size !== held.size || [...visible].some((pane) => !held.has(pane))) this.visible.value = visible;
    this.focused = focused;
    this.later();
  }

  /** A new connection, or none. */
  connected(client: FooClient | undefined): void {
    this.client = client;
    this.attached.clear();
    this.told = 0;
    if (client) this.flush();
    else for (const stream of this.all.peek().values()) stream.offline();
  }

  park(parked: boolean): void {
    this.parked = parked;
    if (!parked) return this.flush();
    for (const stream of this.attached) stream.detach();
    this.attached.clear();
    this.told = 0;
  }

  /** The page came into use: every pane on screen takes its size here. */
  claim(): void {
    for (const stream of this.attached) stream.claim();
  }

  away(): void {
    for (const stream of this.attached) stream.away();
  }

  /** Once the cards that are to be placed now all are. */
  private later(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.queued = false;
    const visible = this.visible.peek();
    for (const stream of this.attached) {
      if (visible.has(stream.pane) && this.of(stream.pane) === stream) continue;
      stream.detach();
      this.attached.delete(stream);
    }
    const { client } = this;
    if (!client || this.parked) return;
    const due = [...this.placed]
      .flatMap((pane) => (visible.has(pane) ? (this.of(pane) ?? []) : []))
      .filter((stream) => !this.attached.has(stream))
      // The focused one first.
      .sort((a, b) => Number(b.pane === this.focused) - Number(a.pane === this.focused));
    // With one pane there is no one for it to go before.
    const several = this.attached.size + due.length > 1;
    for (const stream of due) {
      const first = several && stream.pane === this.focused;
      if (first) this.told = stream.pane;
      stream.attach(client, first);
      this.attached.add(stream);
    }
    const focused = this.of(this.focused);
    if (several && focused && this.attached.has(focused) && this.told !== this.focused) {
      this.told = this.focused;
      focused.prefer();
    }
  }
}
