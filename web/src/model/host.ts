// The host's sessions and panes as it told them. A signal, and each object in
// it, changes only when what it holds does, so that little is drawn again.
import { create, type DescMessage, equals, type MessageShape } from "@bufbuild/protobuf";
import { batch, type ReadonlySignal, type Signal, signal } from "@preact/signals";
import {
  type Event, type ListReply, type PaneInfo, PaneInfoSchema, type PaneStatus, PaneStatusSchema, type Session,
  SessionSchema,
} from "../gen/foo_pb.ts";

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
  /** One for each pane asked about, so that what reads one is not told of others. */
  private readonly each = new Map<number, Signal<PaneInfo | undefined>>();
  private readonly lastList = signal<{ now: number } | undefined>(undefined);
  /** In order. */
  readonly sessions: ReadonlySignal<readonly Session[]> = this.allSessions;
  readonly panes: ReadonlySignal<ReadonlyMap<number, PaneInfo>> = this.allPanes;
  readonly layouts: ReadonlySignal<boolean> = this.hasLayouts;
  /** What is saved about this host goes under this; "" until known. */
  readonly key: ReadonlySignal<string> = this.hostKey;
  /** The host's clock at the latest List: nothing saved of it can be later. */
  readonly listedAt: ReadonlySignal<{ now: number } | undefined> = this.lastList;

  /** Events before the first List say nothing that it will not. */
  private told = false;
  /** The order last told: it may name a session that is told only after it. */
  private order: readonly number[] = [];
  /** The host's clock less the local monotonic one. */
  private ahead = Date.now() - performance.now();
  /**
   * Times of statuses that were later than the host's clock, which has then gone
   * back, and what each was cut to: told again, it is not news again.
   */
  private readonly cut = new Map<bigint, bigint>();

  constructor(private readonly hostId: () => string) {}

  /** One pane, there or not yet. `panes` is for listing them. */
  pane(id: number): ReadonlySignal<PaneInfo | undefined> {
    let one = this.each.get(id);
    if (!one) this.each.set(id, (one = signal(this.allPanes.peek().get(id))));
    return one;
  }

  /** For logging out, or another host. */
  clear(): void {
    this.told = false;
    this.order = [];
    this.cut.clear();
    this.ahead = Date.now() - performance.now();
    batch(() => {
      this.hasLayouts.value = false;
      this.hostKey.value = "";
      this.lastList.value = undefined;
      this.setPanes(new Map());
      this.allSessions.value = [];
    });
  }

  listed(reply: ListReply, instance: string, version: number): void {
    const layouts = version >= LAYOUTS;
    this.told = true;
    if (reply.nowMs) this.ahead = Number(reply.nowMs) - performance.now();
    batch(() => {
      this.hasLayouts.value = layouts;
      this.hostKey.value = layouts && instance ? `${this.hostId()}.${instance}` : "";

      const panes = this.allPanes.peek();
      const now = reply.nowMs || undefined;
      const next = new Map(
        reply.panes.map((p) => {
          const info = this.stated(p.status ? { ...p, status: this.bounded(p.status, now) } : p, layouts);
          return [p.pane, kept(PaneInfoSchema, panes.get(p.pane), info)];
        }),
      );
      if (next.size !== panes.size || [...next].some(([id, p]) => panes.get(id) !== p)) this.setPanes(next);

      const sessions = new Map(this.allSessions.peek().map((s) => [s.session, s]));
      const told = layouts ? reply.sessions : reply.panes.map((p) => madeUp(p.pane));
      this.order = [];
      set(this.allSessions, told.map((s) => kept(SessionSchema, sessions.get(s.session), s)));
      if (now !== undefined) this.lastList.value = { now: Number(now) };
    });
  }

  event({ pane, kind }: Event): void {
    if (!this.told) return;
    switch (kind.case) {
      case "created":
        batch(() => {
          this.put(this.stated(kind.value, this.hasLayouts.peek()));
          if (!this.hasLayouts.peek()) this.session(madeUp(pane));
        });
        return;
      case "exited": {
        const panes = new Map(this.allPanes.peek());
        batch(() => {
          if (panes.delete(pane)) this.setPanes(panes, pane);
          if (!this.hasLayouts.peek()) this.closed(pane);
        });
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
      case "status": {
        const status = this.bounded(kind.value);
        this.atLeast(status);
        return this.change(pane, { status });
      }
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

  /** `now` is the host's clock, if it was told with the status. */
  private bounded(status: PaneStatus, now?: bigint): PaneStatus {
    const to = (time: bigint) => {
      let cut = this.cut.get(time);
      if (now !== undefined && (time > now || cut !== undefined)) {
        cut = cut !== undefined && cut <= now ? cut : now;
        this.cut.set(time, cut);
      }
      return cut ?? time;
    };
    let { attention, agent, command } = status;
    if (attention) attention = { ...attention, atMs: to(attention.atMs) };
    if (agent) agent = { ...agent, atMs: to(agent.atMs) };
    if (command) {
      // Both by as much, so that it ran as long as it did.
      const { startedMs, endedMs } = command;
      const last = endedMs ?? startedMs;
      const back = last - to(last);
      if (back) command = { ...command, startedMs: startedMs - back, ...(endedMs !== undefined && { endedMs: endedMs - back }) };
    }
    return { ...status, attention, agent, command };
  }

  /**
   * A status cannot be of the future. Without this, a look taken just after it
   * arrived could count as older than what it saw.
   */
  private atLeast({ attention, agent, command }: PaneStatus): void {
    for (const at of [attention?.atMs, agent?.atMs, command?.startedMs, command?.endedMs]) {
      if (at !== undefined) this.ahead = Math.max(this.ahead, Number(at) - performance.now());
    }
  }

  /** In a batch. Only `changed` differs, if that is told. */
  private setPanes(panes: ReadonlyMap<number, PaneInfo>, changed?: number): void {
    this.allPanes.value = panes;
    for (const id of changed === undefined ? this.each.keys() : [changed]) {
      const one = this.each.get(id);
      if (one) one.value = panes.get(id);
    }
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
    this.sort(sessions);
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
