// The page's sessions: the model of the host, what of it is on screen and
// streaming, and what the person asks of the server. Nothing here polls.
import { create, equals, type MessageInitShape } from "@bufbuild/protobuf";
import { batch, computed, effect, signal, untracked } from "@preact/signals";
import { Arrangement, type Target as Shown } from "./arrangement.ts";
import { SAID_MS, say, ui } from "./commands.ts";
import {
  CloseReply_Result, CloseSchema, CreateSchema, EndSessionSchema, type Event, KillSchema, ListSchema, type ListReply, MoveSessionSchema, type Node, type PaneStatus,
  PaneStatusSchema, PlaceSchema, RenameSchema, SetWeightsSchema, SwapSchema, type TargetSchema,
} from "./gen/foo_pb.ts";
import type { Link } from "./link/link.ts";
import { HostModel } from "./model/host.ts";
import { Seen } from "./model/seen.ts";
import { panesOf } from "./model/status.ts";
import type { Move } from "./model/tree.ts";
import { Streams } from "./streams.ts";
import { type Bus, type Env, type Out, Own, Windows } from "./windows.ts";
import { type ClientEvents, type FooClient, FooError } from "./wire/client.ts";

/** How long a header says that a window was not opened or not raised. */
const WINDOW_MS = 5_000;
/** Hidden this long, the page stops streaming; away this long, another may have taken over. */
const AWAY_MS = 10_000;
/** The most typing held for a pane that is not there yet. */
const HELD_BYTES = 64 * 1024;
/**
 * What the server says unasked that the person should know. A `screen_reset`
 * needs nothing: the screen goes on by itself.
 */
const NOTICES: Record<string, string> = {
  input_dropped: "Some input was lost.",
  // No screen is kept for now, so there may be none to restore from.
  screen_disabled: "This screen may not survive a reload.",
};

/** What is said of a request the host refused, by its code. */
const REFUSED: Record<string, string> = {
  no_such_pane: "That pane has closed.",
  no_such_session: "That session has ended.",
  no_such_tab: "That tab has closed.",
  no_such_split: "Those panes have changed.",
  bad_layout: "The panes can't be arranged that way.",
};

/** Where a pane goes. */
type To = NonNullable<MessageInitShape<typeof TargetSchema>["to"]>;

/** Typed while a request that moves the keyboard is unanswered. */
interface Held {
  /** The pane that had the keyboard. */
  from: number;
  /** It asked for a password: what is held may be one. */
  asked: boolean;
  /** Whose input is held. */
  panes: Set<number>;
  /** The latest request, which decides where it goes. */
  request: number;
  /** A close holds it: a move of the person's own drops it. */
  byClose?: boolean;
  /**
   * Closes were answered: the next pane the keyboard reaches outside these gets
   * it.
   */
  gone?: ReadonlySet<number>;
  /** The pane it goes to, once known. */
  to?: number;
  chunks: Uint8Array[];
  size: number;
  /** It passed the limit: none of it is sent. */
  over?: boolean;
}

const besides = ({ beside, down, before }: Move) => ({ case: "beside" as const, value: { pane: beside, down, before } });

export type Followed = Pick<Link, "client" | "serverUp" | "state" | "error" | "startServer" | "typing" | "hostId">;

export class Workspace {
  readonly model = new HostModel(() => this.link?.hostId ?? "");
  readonly seen = new Seen(this.model);
  readonly streams = new Streams();
  readonly arrangement = new Arrangement(this.model, this.streams);
  /** Whether there is a connection to ask anything on. */
  readonly online = signal(false);
  /** Weights a split is being given, drawn in place of the server's until it has them. */
  readonly weights = signal<ReadonlyMap<number, readonly number[]>>(new Map());
  /** Those not yet sent, and those sent and not yet answered. */
  private readonly due = new Set<number>();
  private readonly sent = new Map<number, readonly number[]>();
  private frame = 0;
  private forget?: ReturnType<typeof setTimeout>;
  private held?: Held;
  /** A session a close kept is leaving the window, which is not the person's move. */
  private keeping = false;
  /** Panes asked to close, until they are gone or kept. */
  private readonly closing = new Set<number>();
  private requests = 0;
  /** What the link's client is to call. */
  readonly events: ClientEvents = {
    list: (reply) => this.listed(reply),
    event: (event) => this.event(event),
    attached: (attached, id) => {
      this.streams.of(attached.pane)?.attached(attached, id);
      this.handOver();
    },
    output: (pane, bytes) => this.streams.of(pane)?.output(bytes),
    snapshot: (pane, bytes) => this.streams.of(pane)?.snapshot(bytes),
    // Permissions come later: until then, no program gets anything.
    policy: (id) => this.client?.reply(id, false),
    error: ({ code }) => {
      const notice = NOTICES[code];
      if (notice && this.link) this.link.error.value = notice;
    },
  };

  /** The windows this page knows of; none in a window of its own. */
  windows?: Windows;
  /** What this window is, if it is the window of one pane or tab. */
  own?: Own;
  /** The host's list has been heard, so that what it lacks is gone. */
  private told = false;
  /** This window has been left, so that it is no longer taken to be in use. */
  private blurred = false;
  private link?: Followed;
  private client?: FooClient;
  /** The instance of the server last connected to; "" below version 3. */
  private instance?: string;
  /** The status of each pane on screen as it was last looked at. */
  private readonly looked = new Map<number, PaneStatus>();
  /** A session asked for while there was no server. */
  private wanted = false;
  /** Another client's size came to apply since the person last used this page. */
  private superseded = false;
  private hiding?: ReturnType<typeof setTimeout>;
  private leaving?: ReturnType<typeof setTimeout>;

  constructor() {
    this.arrangement.onDrawn = () => this.look();
    this.streams.released = () => this.arrangement.update();
    // A window of its own was just opened to be used, before it may say it has the focus.
    this.streams.may = () => !document.hidden && (document.hasFocus() || (!!this.own && !this.blurred)) && !this.superseded;
    this.streams.foreign = () => (this.superseded = true);
    this.arrangement.shows = (pane) => this.shows(pane);
    this.arrangement.elsewhere = (target) => this.raiseInstead(target);
  }

  /** As the main page: panes and tabs can be given windows of their own. Before `follow`. */
  openWindows(env: Env, bus: Bus): Windows {
    const { sessions, panes, key } = this.model;
    const tabs = () => sessions.value.flatMap((s) => s.tabs);
    this.windows = new Windows(env, bus, {
      // A host below version 3 tells no instance.
      scope: computed(() => key.value || (panes.value.size ? (this.link?.hostId ?? "") : "")),
      has: (what) => ("pane" in what ? panes.value.has(what.pane) : tabs().some((t) => t.tab === what.tab)),
      ofTab: (tab) => panesOf(tabs().find((t) => t.tab === tab)?.root),
      tabOf: (pane) => tabs().find((t) => panesOf(t.root).includes(pane))?.tab,
    });
    this.windows.refused = () => this.notice("Your browser kept its window behind.");
    this.windows.docked = (pane) => this.reveal(pane);
    this.windows.typing = (held) => {
      const pane = this.arrangement.focused.peek();
      return held.includes(pane) && !!this.streams.of(pane)?.typedInto();
    };
    return this.windows;
  }

  /** As the window of one pane or tab. Before `follow`. */
  beOwn(what: Out, env: Env, bus: Bus): Own {
    this.arrangement.saves = { prefix: "foo.own.shown", lasting: false };
    return (this.own = new Own(what, env, bus));
  }

  /** Whether the pane is this page's to show. */
  shows(pane: number): boolean {
    if (this.own) return this.own.shows(pane, this.model.panes.value.get(pane)?.tab);
    return !this.windows?.hidden.value.has(pane);
  }

  /** Whether anything of the session is shown here, were it chosen. */
  here(session: number): boolean {
    return this.panesIn({ session }).some((pane) => this.shows(pane));
  }

  private panesIn({ session, tab, pane }: Partial<Shown>): number[] {
    if (pane !== undefined) return [pane];
    const tabs = this.model.sessions.value.flatMap((s) => (session === undefined || s.session === session ? s.tabs : []));
    return tabs.flatMap((t) => (tab === undefined || t.tab === tab ? panesOf(t.root) : []));
  }

  /** Whether every pane of this is in other windows. */
  away(what: Partial<Shown>): boolean {
    const hidden = this.windows?.hidden.value;
    const panes = hidden?.size ? this.panesIn(what) : [];
    return panes.length > 0 && panes.every((pane) => hidden!.has(pane));
  }

  /** Opens it in a window of its own; in the event that asks, or the browser blocks it. */
  undock(what: Out): boolean {
    const windows = this.windows;
    if (!windows) return false;
    const panes = this.panesIn(what);
    // So that the keyboard goes on from them, as from panes that end.
    for (const pane of panes) this.arrangement.ending(pane);
    const opened = windows.undock(what);
    for (const pane of panes) this.arrangement.spared(pane);
    if (!opened) {
      const focused = this.arrangement.focused.peek();
      this.notice("Your browser blocked the window.", panes.includes(focused) ? focused : panes[0]);
      return false;
    }
    // Typing on its way must not land at a password that was not asked for.
    const now = this.arrangement.focused.peek();
    if (now && this.asks(now)) {
      this.arrangement.take(now);
      document.querySelector<HTMLElement>(`.pane[data-pane="${now}"]`)?.focus();
    }
    return true;
  }

  /** Closes whatever windows have panes of this. */
  dockBack(what: Partial<Shown>): void {
    const back = this.panesIn(what).filter((pane) => !this.shows(pane));
    for (const pane of back) this.windows?.dock({ pane });
    if (back[0]) this.reveal(back[0]);
  }

  /** The windows a reload found closed, as many as the browser lets open. */
  reopen(): void {
    for (const what of this.windows?.closed.peek() ?? []) {
      if (!this.undock(what)) return;
    }
  }

  /** What is chosen and is wholly in another window has that brought forward. */
  private raiseInstead(target: Shown): boolean {
    if (!this.away(target)) return false;
    const pane = this.panesIn(target)[0];
    if (pane) this.windows!.raise({ pane });
    // The keyboard stays where it was, and not nowhere.
    queueMicrotask(() => {
      if (document.activeElement === document.body) this.arrangement.focus(this.arrangement.focused.peek());
    });
    return true;
  }

  /** Said briefly in a header, or with no pane in the host block. */
  private notice(text: string, pane = this.arrangement.focused.peek()): void {
    if (pane && this.shows(pane)) return say(pane, text, WINDOW_MS);
    const focused = this.arrangement.focused.peek();
    if (focused) say(focused, text, WINDOW_MS);
    else this.sayHost(text);
  }

  /** A window of its own goes once the host has none of what it was for. */
  private settle(): void {
    const { own } = this;
    if (!own || !this.told) return;
    const tabs = new Map([...this.model.panes.peek()].map(([pane, info]) => [pane, info.tab]));
    own.settle(tabs, this.arrangement.focused.peek());
  }

  /**
   * The person used the page: a key, a click or a terminal's focus. Its panes
   * on screen then take the sizes that fit here.
   */
  readonly use = (): void => {
    this.superseded = false;
    this.streams.claim();
  };

  /** Follows the connection and the page; returns how to stop. */
  follow(link: Followed): () => void {
    this.link = link;
    const visibility = () => this.visibility();
    const blur = () => {
      this.blurred = true;
      this.windows?.blurred();
      clearTimeout(this.leaving);
      this.leaving = setTimeout(() => this.streams.away(), AWAY_MS);
    };
    const focus = () => {
      this.blurred = false;
      clearTimeout(this.leaving);
      this.windows?.focused();
      this.look();
    };
    document.addEventListener("visibilitychange", visibility);
    addEventListener("blur", blur);
    addEventListener("focus", focus);
    // Once it is where it goes.
    const moved = () => queueMicrotask(() => this.windows?.moved());
    document.addEventListener("focusin", moved);
    document.addEventListener("focusout", moved);
    // Before anything acts on them.
    addEventListener("keydown", this.use, true);
    addEventListener("pointerdown", this.use, true);
    if (document.hidden) visibility();
    let shown = 0;
    let elsewhere: ReadonlySet<number> | undefined;
    const stops = [
      // What other windows hold, or this one, is shown or hidden as it changes.
      effect(() => {
        const now = this.own ? ("tab" in this.own.what ? this.own.away.value : this.own.panes.value) : this.windows?.hidden.value;
        if (elsewhere && now !== elsewhere) untracked(() => this.arrangement.update());
        elsewhere = now;
      }),
      effect(() => {
        const client = link.client.value;
        untracked(() => this.connected(client));
      }),
      effect(() => {
        const state = link.state.value;
        // A session still wanted is not made long after it was asked for.
        if (state !== "online") this.wanted = false;
        if (state === "login" || state === "other-host") {
          this.instance = undefined;
          untracked(() => this.clear());
        }
      }),
      effect(() => void (link.typing.value = this.streams.typing())),
      // A notice was about the pane then focused.
      effect(() => {
        const focused = this.arrangement.focused.value;
        untracked(() => {
          if (shown && shown !== focused && Object.values(NOTICES).includes(link.error.peek())) this.unsaid();
          shown = focused;
          this.passOn();
        });
      }),
      // The server would not start.
      effect(() => void (link.error.value && (this.wanted = false))),
    ];
    return () => {
      for (const stop of stops) stop();
      clearTimeout(this.hiding);
      clearTimeout(this.leaving);
      clearTimeout(this.forget);
      cancelAnimationFrame(this.frame);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("focusin", moved);
      document.removeEventListener("focusout", moved);
      removeEventListener("blur", blur);
      removeEventListener("focus", focus);
      removeEventListener("keydown", this.use, true);
      removeEventListener("pointerdown", this.use, true);
    };
  }

  /** A new session, starting the server first when there is none. */
  async create(): Promise<void> {
    const client = this.client;
    if (!client) {
      // Out of reach of the host, nothing is saved up.
      if (this.link?.state.value !== "online") return;
      this.wanted = true;
      if (!this.link.serverUp.value) this.link.startServer();
      return;
    }
    const { cols, rows } = this.streams.of(this.arrangement.focused.peek())?.size() ?? { cols: 0, rows: 0 };
    const value = create(CreateSchema, { cols, rows });
    const held = this.hold(this.arrangement.focused.peek());
    const reply = await this.asked("Couldn't start a session", client.request({ case: "create", value }));
    // A session made so takes its pane's number.
    if (reply?.case === "createReply") this.arrangement.show({ session: reply.value.pane, pane: reply.value.pane });
    this.give(held, reply?.case === "createReply" ? reply.value.pane : undefined);
  }

  /**
   * Ends every pane of a session. Without `force`, a version 3 host ends none
   * if any is busy, and those are returned.
   */
  async end(session: number, force = true): Promise<readonly number[]> {
    const client = this.client;
    const tabs = this.model.sessions.peek().find((s) => s.session === session)?.tabs;
    if (!client || !tabs) return [];
    const panes = tabs.flatMap((tab) => panesOf(tab.root));
    // Before they go: the view is not to follow them.
    for (const pane of panes) this.arrangement.ending(pane);
    const spare = (pane: number) => this.arrangement.spared(pane);
    const failure = "Couldn't end the session";
    if (this.model.layouts.peek()) {
      const value = create(EndSessionSchema, { session, force });
      const reply = await this.asked(failure, client.request({ case: "endSession", value }));
      const busy = reply?.case === "endSessionReply" ? reply.value.busy : [];
      if (!reply || busy.length) panes.forEach(spare);
      return busy;
    }
    const requests = panes.map((pane) =>
      client.request({ case: "kill", value: create(KillSchema, { pane }) }).catch((error: unknown) => {
        spare(pane);
        throw error;
      }),
    );
    await this.asked(failure, Promise.all(requests));
    return [];
  }

  /** A shell beside the pane, or below it, in its folder. */
  async split(pane: number, down: boolean): Promise<void> {
    await this.opened(pane, { case: "beside", value: { pane, down } }, "");
  }

  /** A new tab of the session, in the folder of `from`. */
  async newTab(session: number, from: number): Promise<void> {
    await this.opened(from, { case: "session", value: session }, this.model.panes.peek().get(from)?.cwd ?? "");
  }

  private async opened(like: number, to: To, cwd: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    const { cols, rows } = this.streams.of(like)?.size() ?? { cols: 0, rows: 0 };
    const value = create(CreateSchema, { cols, rows, cwd, target: { to } });
    const held = this.hold(this.arrangement.focused.peek());
    this.own?.splitting();
    const reply = await this.asked("Couldn't open a shell", client.request({ case: "create", value }));
    if (reply?.case === "createReply") {
      this.own?.add(reply.value.pane);
      this.reveal(reply.value.pane);
    } else this.own?.tell();
    this.give(held, reply?.case === "createReply" ? reply.value.pane : undefined);
  }

  /** Shows the pane where it now is, with the keyboard. */
  private reveal(pane: number): void {
    const session = this.model.sessions.peek().find((s) => s.tabs.some((t) => panesOf(t.root).includes(pane)));
    // Not told of yet: it is shown once it is.
    this.arrangement.show({ session: session?.session ?? pane, pane });
  }

  /**
   * Closes panes: an idle shell ends; anything else goes on, and leaves the
   * window if it was all its session had. One already closing is left to it.
   */
  async close(...asked: number[]): Promise<void> {
    const client = this.client;
    const panes = asked.filter((pane) => !this.closing.has(pane));
    if (!client || !panes.length) return;
    const focused = this.arrangement.focused.peek();
    const held = panes.includes(focused) ? this.hold(focused) : undefined;
    if (held !== undefined) this.held!.byClose = true;
    const done = await Promise.all(
      panes.map(async (pane) => {
        this.closing.add(pane);
        // Before it goes: the view is not to follow it, and the keyboard goes on.
        this.arrangement.ending(pane);
        const spare = () => {
          this.arrangement.spared(pane);
          this.closing.delete(pane);
        };
        const request = client.request({ case: "close", value: create(CloseSchema, { pane }) }).catch((error: unknown) => {
          spare();
          throw error;
        });
        const reply = await this.asked("Couldn't close the pane", request);
        if (reply?.case !== "closeReply") return;
        if (reply.value.result === CloseReply_Result.KEPT) {
          spare();
          this.keeping = true;
          // Still the person's doing, for where the keyboard goes.
          this.arrangement.ending(pane);
          if (this.own) this.handBack(pane);
          else this.takeOut(reply.value.session);
          this.keeping = false;
          this.arrangement.spared(pane);
        }
        return pane;
      }),
    );
    // Not what holds the typing: it may have been waiting for these answers.
    if (held === undefined || this.held?.request !== held) return this.passOn();
    const gone = new Set(done.filter((pane) => pane !== undefined));
    // The keyboard's pane stays: what was typed at it is its own.
    if (!gone.has(focused)) return this.give(held, undefined);
    this.held.gone = gone;
    this.passOn();
  }

  /** A pane that a close kept leaves this window, and the window goes with its last. */
  private handBack(pane: number): void {
    this.own!.drop(pane);
    if (![...this.model.panes.peek().keys()].some((other) => other !== pane && this.shows(other))) this.own!.dock();
  }

  /** True if the input is kept for the pane the keyboard is going to. */
  holds(pane: number, bytes: Uint8Array): boolean {
    const held = this.held;
    // Closing, a pane may have the keyboard for a moment on its way.
    if (!held || !(held.panes.has(pane) || this.closing.has(pane))) return false;
    // Part of what was typed could do what the whole would not: all or nothing.
    if (held.over || held.size + bytes.length > HELD_BYTES) {
      held.over = true;
      held.chunks = [];
    } else {
      held.size += bytes.length;
      held.chunks.push(bytes);
    }
    return true;
  }

  /** Before a request that will move the keyboard off `pane`: its number, for `give`. */
  private hold(pane: number): number | undefined {
    if (!pane) return;
    const request = ++this.requests;
    const held = (this.held ??= { from: pane, asked: false, panes: new Set(), request, chunks: [], size: 0 });
    held.asked ||= this.asks(pane);
    held.panes.add(pane);
    held.request = request;
    held.gone = held.to = held.byClose = undefined;
    return request;
  }

  /** The request was answered: what is held goes to `to`, or back where it was typed. */
  private give(request: number | undefined, to: number | undefined): void {
    const held = this.held;
    if (!held || held.request !== request) return;
    held.to = to ?? held.from;
    held.panes.add(held.to);
    // Gone meanwhile: there is nothing to give it back to.
    if (to === undefined && !this.streams.of(held.to)) this.held = undefined;
    else this.handOver();
  }

  /** After a close: once the keyboard is past what closed, what was typed follows. */
  private passOn(): void {
    const held = this.held;
    const focused = this.arrangement.focused.peek();
    // Moved by the person meanwhile, nothing says which pane the typing was for.
    if (held?.byClose && this.arrangement.asking && !this.keeping) {
      this.held = undefined;
      if (held.size || held.over) this.notSent(focused);
      return;
    }
    if (!held?.gone || held.gone.has(focused) || this.closing.has(focused)) return;
    held.gone = undefined;
    if (focused) return this.give(held.request, focused);
    this.held = undefined;
    // The window is empty: there is no pane to give it to.
    if (held.size) this.notSent(0);
  }

  /** Says so in the pane's header, or with no pane in the host block. */
  private notSent(pane: number): void {
    const text = "What you typed was not sent.";
    if (pane) say(pane, text);
    else this.sayHost(text);
  }

  private asks(pane: number): boolean {
    return !!this.model.panes.peek().get(pane)?.asksSecret;
  }

  private handOver(): void {
    const held = this.held;
    if (!held?.to) return;
    // A password may be typed only by someone who sees it asked for.
    const asks = this.asks(held.to);
    if (asks || held.asked) {
      this.held = undefined;
      const why = asks ? "this pane asks for a password" : "a password was being asked for";
      if (held.size) say(held.to, `Not sent, as ${why}.`);
      return;
    }
    if (!this.streams.of(held.to)?.ready) return;
    this.held = undefined;
    if (held.over) say(held.to, "Too much to hold: nothing you typed or pasted was sent.");
    for (const bytes of held.chunks) ui.panes.get(held.to)?.send(bytes);
  }

  /** Out of the window, not ended; the only one shown gives way to the one used before. */
  takeOut(session: number): void {
    const shown = this.arrangement.shown.peek();
    if (!shown.some((entry) => entry.session === session)) return;
    const next = shown.length > 1 ? undefined : this.arrangement.order.peek().find((id) => id !== session && this.here(id));
    if (next === undefined) this.arrangement.leave(session);
    else this.arrangement.show({ session: next });
  }

  /** Moves a pane, which stays shown and takes the keyboard along. */
  async place(pane: number, to: To): Promise<void> {
    if (await this.placed(pane, to)) this.reveal(pane);
  }

  /** Several moves one after another, as the Move mode made them. */
  async moves(pane: number, moves: readonly Move[]): Promise<void> {
    for (const move of moves) {
      if (!(await this.placed(move.pane, besides(move)))) break;
    }
    this.reveal(pane);
  }

  /** The two change places, and the places keep their sizes. */
  async swap(pane: number, other: number): Promise<void> {
    const client = this.client;
    if (!client) return;
    const value = create(SwapSchema, { pane, with: other });
    if (await this.asked("Couldn't swap the panes", client.request({ case: "swap", value }))) this.reveal(pane);
  }

  private async placed(pane: number, to: To): Promise<boolean> {
    const client = this.client;
    if (!client) return false;
    const value = create(PlaceSchema, { what: { case: "pane", value: pane }, target: { to } });
    return !!(await this.asked("Couldn't move the pane", client.request({ case: "place", value })));
  }

  async moveSession(session: number, index: number): Promise<void> {
    const client = this.client;
    const value = create(MoveSessionSchema, { session, index });
    if (client) await this.asked("Couldn't move it", client.request({ case: "moveSession", value }));
  }

  /** A tab, among those of its session. */
  async moveTab(tab: number, session: number, index: number): Promise<void> {
    const client = this.client;
    const value = create(PlaceSchema, { what: { case: "tab", value: tab }, target: { to: { case: "tabAt", value: { session, index } } } });
    if (client) await this.asked("Couldn't move the tab", client.request({ case: "place", value }));
  }

  /** An empty name goes back to the automatic one. */
  async rename(what: { case: "session" | "tab"; value: number }, name: string): Promise<void> {
    const client = this.client;
    if (client) await this.asked("Couldn't rename", client.request({ case: "rename", value: create(RenameSchema, { what, name }) }));
  }

  /** The weights a split has, or is being given. */
  weightsOf(split: number): readonly number[] | undefined {
    return this.weights.peek().get(split) ?? this.weightsHeld(split);
  }

  /** The weights the host has for a split. */
  weightsHeld(split: number): readonly number[] | undefined {
    const find = (node: Node | undefined): Node[] | undefined => {
      if (node?.kind.case !== "split") return;
      const { children } = node.kind.value;
      if (node.kind.value.split === split) return children;
      for (const child of children) {
        const found = find(child);
        if (found) return found;
      }
    };
    for (const { tabs } of this.model.sessions.peek()) {
      for (const { root } of tabs) {
        const found = find(root);
        if (found) return found.map((child) => child.weight || 1);
      }
    }
  }

  /** Draws the split so at once, and tells the server once a frame at most. */
  resize(split: number, weights: readonly number[]): void {
    this.weights.value = new Map(this.weights.peek()).set(split, weights);
    this.due.add(split);
    this.frame ||= requestAnimationFrame(() => this.flush());
  }

  /** Drops what a split was being given: the host's is drawn. */
  unweigh(split: number): void {
    this.due.delete(split);
    const next = new Map(this.weights.peek());
    next.delete(split);
    this.weights.value = next;
  }

  /** Sends what is due now: the last of a drag always goes out. */
  flush(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    for (const split of this.due) {
      this.due.delete(split);
      void this.weigh(split);
    }
  }

  private async weigh(split: number): Promise<void> {
    const weights = this.weights.peek().get(split);
    const client = this.client;
    if (!weights) return;
    const sent = this.sent.get(split);
    const same = (other?: readonly number[]) => other?.length === weights.length && weights.every((w, i) => w === other[i]);
    // Nothing that the server has or is about to have.
    const last = sent ?? this.weightsHeld(split);
    if (client && !same(last)) {
      this.sent.set(split, weights);
      const value = create(SetWeightsSchema, { split, weights: [...weights] });
      await this.asked("Couldn't resize", client.request({ case: "setWeights", value }));
      if (this.sent.get(split) === weights) this.sent.delete(split);
    } else if (sent) return;
    // Answered, either way: what the host has is drawn again.
    if (this.weights.peek().get(split) === weights) {
      const next = new Map(this.weights.peek());
      next.delete(split);
      this.weights.value = next;
    }
  }

  /** A request of the person's: what the server refuses is said in the host block. */
  private async asked<T>(failure: string, request: Promise<T>): Promise<T | undefined> {
    this.unsaid();
    try {
      const reply = await request;
      this.unsaid();
      return reply;
    } catch (error) {
      // Cut off with its connection, which the page already shows.
      if (this.link && error instanceof FooError && error.code !== "closed") {
        // Never the host's own text.
        this.sayHost(REFUSED[error.code] ?? `${failure}.`);
      }
    }
  }

  /** Says it in the host block, for a while. */
  private sayHost(text: string): void {
    if (!this.link) return;
    this.link.error.value = text;
    clearTimeout(this.forget);
    this.forget = setTimeout(() => this.link?.error.peek() === text && this.unsaid(), SAID_MS);
  }

  private unsaid(): void {
    if (this.link) this.link.error.value = "";
  }

  private connected(client: FooClient | undefined): void {
    const had = this.client;
    this.client = client;
    this.online.value = !!client;
    // Nothing on its way is answered now.
    this.sent.clear();
    if (!client && (this.held?.size || this.held?.over)) say(this.held.from, "What you typed was not sent.");
    if (!client) {
      this.held = undefined;
      this.closing.clear();
    }
    if (!client) this.weights.value = new Map();
    // What was refused on a connection that is gone no longer matters.
    if (!client && had) this.unsaid();
    if (client) {
      // Before anything is attached: its numbers name other panes.
      if (this.instance !== undefined && client.instance !== this.instance) {
        this.clear(!!this.streams.of(this.arrangement.focused.peek())?.hasKeyboard());
      }
      this.instance = client.instance;
    }
    client?.request({ case: "list", value: create(ListSchema) }).then(
      () => this.unsaid(),
      () => {},
    );
    this.streams.connected(client);
  }

  private clear(keyboard = true): void {
    this.looked.clear();
    this.told = false;
    batch(() => {
      this.model.clear();
      this.arrangement.clear(keyboard);
    });
  }

  private listed(reply: ListReply): void {
    const { client } = this;
    if (!client) return;
    batch(() => {
      this.model.listed(reply, client.instance, client.version, client.home);
      this.told = true;
      this.own?.listed(this.model.key.peek() || (this.link?.hostId ?? ""));
      this.settle();
      this.arrangement.update();
    });
    if (this.wanted) {
      this.wanted = false;
      void this.create();
    }
  }

  private event(event: Event): void {
    const { pane, kind } = event;
    // Before the layout follows: a password field then keeps its pane's place.
    if (kind.case === "exited") this.closing.delete(pane);
    if (kind.case === "exited" && this.held?.to === pane) this.held = undefined;
    if (kind.case === "exited") this.streams.of(pane)?.ended();
    else if (kind.case === "resized") this.streams.of(pane)?.resized(kind.value.cols, kind.value.rows);
    batch(() => {
      this.model.event(event);
      this.settle();
      this.arrangement.update();
    });
    // The pane it goes to may have begun to ask for a password.
    this.handOver();
  }

  /**
   * Tells `seen` of the panes that came on screen, or whose status changed
   * there. Never for what another window saw: two would overwrite each other.
   */
  private look(): void {
    const visible = this.streams.visible.peek();
    for (const pane of this.looked.keys()) if (!visible.has(pane)) this.looked.delete(pane);
    if (!this.client || document.hidden || !document.hasFocus()) return;
    for (const pane of visible) {
      const status = this.model.panes.peek().get(pane)?.status;
      const last = this.looked.get(pane);
      if (!status || (last && equals(PaneStatusSchema, last, status))) continue;
      this.looked.set(pane, status);
      this.seen.look(pane);
    }
  }

  private visibility(): void {
    clearTimeout(this.hiding);
    if (document.hidden) {
      this.hiding = setTimeout(() => this.streams.park(true), AWAY_MS);
    } else {
      this.streams.park(false);
      this.look();
    }
  }
}
