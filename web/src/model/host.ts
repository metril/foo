// The host's sessions and panes as it told them. A signal, and each object in
// it, changes only when what it holds does, so that little is drawn again.
import { create, type DescMessage, equals, type MessageShape } from "@bufbuild/protobuf";
import { batch, type ReadonlySignal, type Signal, signal } from "@preact/signals";
import {
  type Event, type ListReply, type PaneInfo, PaneInfoSchema, PaneStatusSchema, type Session, SessionSchema,
} from "../gen/foo_pb.ts";
import { PerPane } from "./perPane.ts";
import { panesOf } from "./status.ts";

/** The version from which the host keeps sessions. */
const LAYOUTS = 3;

/** What is held, if it says the same as `next`. */
function kept<D extends DescMessage>(schema: D, held: MessageShape<D> | undefined, next: MessageShape<D>): MessageShape<D> {
  return held && equals(schema, held, next) ? held : next;
}

/** Below version 3 each pane is a session of its own. */
const madeUp = (pane: number): Session =>
  create(SessionSchema, { session: pane, tabs: [{ tab: pane, root: { weight: 1, kind: { case: "pane", value: pane } } }] });

const same = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, i) => item === b[i]);

function set<T>(held: Signal<readonly T[]>, next: readonly T[]): void {
  if (!same(held.peek(), next)) held.value = next;
}

export class HostModel {
  private readonly allSessions = signal<readonly Session[]>([]);
  private readonly allPanes = signal<ReadonlyMap<number, PaneInfo>>(new Map());
  private readonly hasLayouts = signal(false);
  private readonly hostKey = signal("");
  /** The home of the host's user, as it told at this connection. */
  readonly home = signal("");
  private readonly each = new PerPane((id) => this.allPanes.peek().get(id));
  /** In order. */
  readonly sessions: ReadonlySignal<readonly Session[]> = this.allSessions;
  readonly panes: ReadonlySignal<ReadonlyMap<number, PaneInfo>> = this.allPanes;
  readonly layouts: ReadonlySignal<boolean> = this.hasLayouts;
  /** What is saved about this host goes under this; "" until known. */
  readonly key: ReadonlySignal<string> = this.hostKey;

  /** Events before the first List say nothing that it will not. */
  private told = false;
  /** The order last told: it may name a session that is told only after it. */
  private order: readonly number[] = [];
  /** The host's clock less the local monotonic one. */
  private ahead = Date.now() - performance.now();
  constructor(private readonly hostId: () => string) {}

  /**
   * One pane, there or not yet. `panes` is for listing them. A List may drop the
   * signal of a gone pane that nothing is subscribed to, so a `computed` over it
   * must be kept subscribed, or made afresh: else it can stay stale for good.
   */
  pane(id: number): ReadonlySignal<PaneInfo | undefined> {
    return this.each.get(id);
  }

  /** For logging out, or another host. */
  clear(): void {
    this.told = false;
    this.order = [];
    this.ahead = Date.now() - performance.now();
    batch(() => {
      this.hasLayouts.value = false;
      this.hostKey.value = "";
      this.home.value = "";
      this.setPanes(new Map());
      this.allSessions.value = [];
    });
    this.each.prune(() => false);
  }

  listed(reply: ListReply, instance: string, version: number, home = ""): void {
    const layouts = version >= LAYOUTS;
    this.told = true;
    if (reply.nowMs) this.ahead = Number(reply.nowMs) - performance.now();
    batch(() => {
      this.hasLayouts.value = layouts;
      this.hostKey.value = layouts && instance ? `${this.hostId()}.${instance}` : "";
      this.home.value = home;

      const panes = this.allPanes.peek();
      const next = new Map(
        reply.panes.map((p) => {
          // Below version 3 each pane is its own session and tab.
          const info = layouts ? this.stated(p, layouts) : { ...p, session: p.pane, tab: p.pane };
          return [p.pane, kept(PaneInfoSchema, panes.get(p.pane), info)];
        }),
      );
      if (next.size !== panes.size || [...next].some(([id, p]) => panes.get(id) !== p)) this.setPanes(next);

      const sessions = new Map(this.allSessions.peek().map((s) => [s.session, s]));
      const told = layouts ? reply.sessions : reply.panes.map((p) => madeUp(p.pane));
      this.order = [];
      set(this.allSessions, told.map((s) => kept(SessionSchema, sessions.get(s.session), s)));
    });
    this.each.prune((id) => this.allPanes.peek().has(id));
  }

  event({ pane, kind }: Event): void {
    if (!this.told) return;
    switch (kind.case) {
      case "created":
        batch(() => {
          this.put(this.placed(this.stated(kind.value, this.hasLayouts.peek())));
          if (!this.hasLayouts.peek()) this.session(madeUp(pane));
        });
        return;
      case "exited": {
        const panes = new Map(this.allPanes.peek());
        batch(() => {
          if (panes.delete(pane)) this.setPanes(panes, pane);
          if (!this.hasLayouts.peek()) this.closed(pane);
        });
        // Else one is kept for every pane there ever was. One still read stays.
        this.each.prune((id) => this.allPanes.peek().has(id));
        return;
      }
      case "title":
        return this.change(pane, { title: kind.value });
      case "cwd":
        return this.change(pane, { cwd: kind.value });
      case "renamed":
        return this.change(pane, { name: kind.value });
      case "resized":
        return this.change(pane, { cols: kind.value.cols, rows: kind.value.rows });
      case "asksSecret":
        return this.change(pane, { asksSecret: kind.value });
      case "status":
        return this.change(pane, { status: kind.value });
      case "session":
        return this.session(kind.value);
      case "sessionClosed":
        return this.closed(kind.value);
      case "order":
        this.order = kind.value.sessions;
        return this.sort([...this.allSessions.peek()]);
    }
  }

  /** The host's time now. */
  clock(): number {
    return this.ahead + performance.now();
  }

  /**
   * From version 3 a pane of which nothing is known yet has an empty status, so
   * that it is named as it will be at its first one.
   */
  private stated(info: PaneInfo, layouts: boolean): PaneInfo {
    return layouts && !info.status ? { ...info, status: create(PaneStatusSchema) } : info;
  }

  /** Where the tree has the pane, whatever the word it came with says. */
  private placed(info: PaneInfo): PaneInfo {
    // Below version 3 it is a session and tab of its own.
    if (!this.hasLayouts.peek()) return { ...info, session: info.pane, tab: info.pane };
    for (const { session, tabs } of this.allSessions.peek()) {
      for (const { tab, root } of tabs) if (panesOf(root).includes(info.pane)) return { ...info, session, tab };
    }
    return info;
  }

  /** In a batch. Only `changed` differs, if that is told. */
  private setPanes(panes: ReadonlyMap<number, PaneInfo>, changed?: number): void {
    this.allPanes.value = panes;
    this.each.update(changed);
  }

  private put(info: PaneInfo): void {
    const panes = this.allPanes.peek();
    const next = kept(PaneInfoSchema, panes.get(info.pane), info);
    if (next !== panes.get(info.pane)) batch(() => this.setPanes(new Map(panes).set(info.pane, next), info.pane));
  }

  private change(pane: number, part: Partial<PaneInfo>): void {
    const info = this.allPanes.peek().get(pane);
    if (info) this.put({ ...info, ...part });
  }

  private session(session: Session): void {
    const sessions = [...this.allSessions.peek()];
    const at = sessions.findIndex((s) => s.session === session.session);
    if (at < 0) sessions.push(session);
    else sessions[at] = kept(SessionSchema, sessions[at], session);
    batch(() => {
      this.sort(sessions);
      for (const { tab, root } of session.tabs) {
        for (const pane of panesOf(root)) this.change(pane, { session: session.session, tab });
      }
    });
  }

  private closed(session: number): void {
    set(this.allSessions, this.allSessions.peek().filter((s) => s.session !== session));
  }

  /** Those the order does not name stay where they are, at the end. */
  private sort(sessions: Session[]): void {
    const at = new Map(this.order.map((id, i) => [id, i]));
    const place = (s: Session) => at.get(s.session) ?? this.order.length;
    set(this.allSessions, sessions.sort((a, b) => place(a) - place(b)));
  }
}
