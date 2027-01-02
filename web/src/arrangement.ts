// What is on screen: the sessions shown and their tabs, the focused pane, who is
// to be given the keyboard, and the panes that keep their terminal. It is drawn
// from the model, and saved so that a reload comes back to it: for this page in
// sessionStorage, and for the next new one in localStorage.
import { create, equals } from "@bufbuild/protobuf";
import { batch, computed, type ReadonlySignal, signal } from "@preact/signals";
import { type Node, NodeSchema, type Session } from "./gen/foo_pb.ts";
import type { HostModel } from "./model/host.ts";
import { panesOf } from "./model/status.ts";
import { layout, prune } from "./model/tree.ts";
import type { PaneStream } from "./pane.ts";

/** Panes that left the screen and keep their terminal. */
const RECENT = 8;
const SAVED = "foo.shown";

export interface Shown {
  session: number;
  tab: number;
  /** What is drawn of the tab. */
  root: Node;
}

export interface Target {
  session: number;
  tab?: number;
  pane?: number;
}

export interface OnScreen {
  of(pane: number): Pick<PaneStream, "keeps" | "endedHere" | "hasKeyboard" | "typedInto"> | undefined;
  show(visible: ReadonlySet<number>, focused: number): void;
}

/** One session shown: its chosen tab, and where that tab was among its tabs. */
interface Slot {
  session: number;
  tab: number;
  at: number;
}

interface Saved {
  slots?: [number, number][];
  active?: number;
  tabs?: [number, number][];
  panes?: [number, number][];
}

const same = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, i) => item === b[i]);

export class Arrangement {
  private readonly drawn = signal<readonly Shown[]>([]);
  private readonly pane = signal(0);
  private readonly kept = signal<readonly number[]>([]);
  private readonly used = signal<readonly number[]>([]);
  /** One session, or two beside each other. */
  readonly shown: ReadonlySignal<readonly Shown[]> = this.drawn;
  readonly focused: ReadonlySignal<number> = this.pane;
  /** The panes that have a terminal: on screen, or left it lately. By number, so that none moves. */
  readonly mounted: ReadonlySignal<readonly number[]> = this.kept;
  private readonly whole = signal(0);
  /** What the shown sessions hold, were none zoomed. */
  private full: readonly Shown[] = [];
  /** The pane that has the whole area of its tab, in this page only; 0 for none. */
  readonly zoomed: ReadonlySignal<number> = this.whole;
  /** Panes and tabs that had the focus, the latest first. */
  private panesUsed: number[] = [];
  private tabsUsed: number[] = [];
  /** Sessions, most recently used first. */
  readonly order: ReadonlySignal<readonly number[]>;
  /** Counts the times the keyboard was passed on, see `take`. */
  readonly turn = signal(0);
  /**
   * Whether the focus is moving because something asked it to, and not as the
   * layout passes it on. Read as it moves.
   */
  asking = false;
  /** Called once what is shown has been worked out. */
  onDrawn = () => {};
  /** Whether a pane is this page's to show: not one that is in another window. */
  shows = (_pane: number) => true;
  /** Raises another window instead, if that is where the target is; see `Windows`. */
  elsewhere = (_target: Target) => false;
  /** Under what it is saved, and whether for the next new page as well. */
  saves = { prefix: SAVED, lasting: true };

  private slots: Slot[] = [];
  private active = 0;
  /** The tab last chosen in each session, and the pane in each tab. */
  private tabs = new Map<number, number>();
  private panes = new Map<number, number>();
  /** Asked for before it was known. */
  private next?: Target & { keyboard: boolean };
  /** The person took the last session out of the window. */
  private left = false;
  private recent: number[] = [];
  private pending = 0;
  /** The pane whose card is to take the keyboard. */
  private card = 0;
  /** Whether the first pane drawn is to take the keyboard. */
  private first = true;
  /** Panes the person ended. */
  private readonly ended = new Set<number>();
  /** Where this host's arrangement is saved. */
  private name = "";
  private saved = "";

  constructor(
    private readonly model: HostModel,
    private readonly streams: OnScreen,
  ) {
    this.order = computed(() => {
      const ids = model.sessions.value.map((s) => s.session);
      const used = this.used.value.filter((id) => ids.includes(id));
      return [...used, ...ids.filter((id) => !used.includes(id))];
    });
  }

  /** Panes by how lately they had the focus. */
  recentPanes(): number[] {
    return this.panesUsed.filter((pane) => this.known(pane));
  }

  /** The pane of this tab that had the focus before. */
  lastPane(): number | undefined {
    const tree = this.tabsOf(this.current()?.session).find((t) => t.tab === this.current()?.tab)?.root;
    const here = tree ? panesOf(tree) : [];
    return this.recentPanes().find((pane) => pane !== this.pane.peek() && here.includes(pane));
  }

  /** The tab of this session that had the focus before. */
  lastTab(): number | undefined {
    const current = this.current();
    const tabs = this.tabsOf(current?.session);
    return this.tabsUsed.find((tab) => tab !== current?.tab && tabs.some((t) => t.tab === tab && prune(t.root!, (p) => this.known(p))));
  }

  /** Runs `move` as one that was asked for, see `asking`. */
  private ask(move: () => void): void {
    const was = this.asking;
    this.asking = true;
    try {
      move();
    } finally {
      this.asking = was;
    }
  }

  /** Gives the focused pane the whole area, or ends that. */
  zoom(): void {
    this.whole.value = this.whole.peek() ? 0 : this.pane.peek();
    this.draw();
    this.give(true);
  }

  show(target: Target, keyboard = true): void {
    this.ask(() => this.showNow(target, keyboard));
  }

  private showNow(target: Target, keyboard: boolean): void {
    if (this.elsewhere(target)) return;
    this.left = false;
    this.whole.value = 0;
    if (!this.place(target)) return void (this.next = { ...target, keyboard });
    this.next = undefined;
    this.draw();
    this.give(keyboard);
  }

  beside(session: number): void {
    if (this.elsewhere({ session })) return;
    const other = this.slots[this.active];
    if (!other || this.slots.some((slot) => slot.session === session)) return this.show({ session });
    const slot = this.slot(session);
    if (!slot) return;
    this.whole.value = 0;
    this.slots = [other, slot];
    this.active = 1;
    this.draw();
    this.give(true);
  }

  focus(pane: number, keyboard = true): void {
    this.ask(() => this.focusNow(pane, keyboard));
  }

  private focusNow(pane: number, keyboard: boolean): void {
    // The terminal or the field has the keyboard already.
    if (!keyboard && pane === this.pane.peek()) return;
    // One the zoom hides ends it.
    if (this.whole.peek() && pane !== this.whole.peek()) {
      const trees = this.slots.flatMap((slot) => this.tabsOf(slot.session).find((t) => t.tab === slot.tab)?.root ?? []);
      if (trees.some((tree) => panesOf(tree).includes(pane))) {
        this.whole.value = 0;
        this.draw();
      }
    }
    const at = this.drawn.peek().findIndex((entry) => panesOf(entry.root).includes(pane));
    if (at < 0) return;
    this.active = at;
    this.panes.set(this.drawn.peek()[at]!.tab, pane);
    this.draw();
    this.give(keyboard);
  }

  /** Takes a session out of the window. */
  leave(session: number): void {
    this.ask(() => this.leaveNow(session));
  }

  private leaveNow(session: number): void {
    const at = this.slots.findIndex((slot) => slot.session === session);
    if (at < 0) return;
    this.whole.value = 0;
    this.slots.splice(at, 1);
    this.active = 0;
    this.left = !this.slots.length;
    this.draw();
    this.give(true);
  }

  /** Whether `pane` is to take the keyboard, which it is told once. */
  take(pane: number): boolean {
    if (!pane || this.pending !== pane) return false;
    this.pending = 0;
    return true;
  }

  /** Whether the card of `pane`, and not its terminal, is to have the keyboard. */
  takeCard(pane: number): boolean {
    if (!pane || this.card !== pane) return false;
    this.card = 0;
    return true;
  }

  /** The person is ending this pane, and the keyboard goes on from it. */
  ending(pane: number): void {
    this.ended.add(pane);
  }

  /** The server would not end it after all. */
  spared(pane: number): void {
    this.ended.delete(pane);
  }

  /**
   * For logging out, another host, or a server that numbers anew. `keyboard`:
   * whether the next pane drawn may take it.
   */
  clear(keyboard = true): void {
    this.first = keyboard;
    this.name = this.saved = "";
    this.slots = [];
    this.tabs.clear();
    this.panes.clear();
    this.recent = [];
    this.panesUsed = [];
    this.tabsUsed = [];
    this.ended.clear();
    this.whole.value = 0;
    this.full = [];
    this.next = undefined;
    this.left = false;
    this.pending = this.active = 0;
    batch(() => {
      this.drawn.value = [];
      this.pane.value = 0;
      this.kept.value = [];
      this.used.value = [];
      this.streams.show(new Set(), 0);
    });
  }

  /** The model has changed: what is shown follows it. */
  update(): void {
    // Before the list there is nothing to hold what was saved against.
    if (this.model.sessions.peek().length || this.model.panes.peek().size) this.load();
    const sessions = this.model.sessions.peek().filter((s) => this.usable(s));
    const has = (session: number) => sessions.some((s) => s.session === session);

    this.follow();
    let asked: boolean | undefined;
    if (this.next && this.place(this.next)) {
      asked = this.next.keyboard;
      this.next = undefined;
    }
    const taken = new Set(this.slots.map((slot) => slot.session));
    const active = this.slots[this.active];
    // Which replaces the one with the focus, to keep the focus in its half.
    let now: Slot | undefined;
    const replace = (slot: Slot) => {
      if (this.entry(slot, this.full)) return slot;
      // Its tab is gone: the one where that was, else another session.
      const same = has(slot.session) ? this.slot(slot.session, Math.max(0, slot.at)) : undefined;
      if (same) return same;
      const ids = this.order.peek();
      const other = ids.find((id) => !taken.has(id) && has(id));
      if (other === undefined) return [];
      taken.add(other);
      return this.slot(other) ?? [];
    };
    this.slots = this.slots.flatMap((slot) => {
      const next = replace(slot);
      if (slot === active && !Array.isArray(next)) now = next;
      return next;
    });
    this.active = Math.max(0, now ? this.slots.indexOf(now) : 0);

    if (!this.slots.length && !this.left && sessions.length) {
      const slot = this.slot(sessions[0]!.session);
      if (slot) this.slots = [slot];
    }
    if (asked === undefined) return this.draw(true);
    this.draw();
    this.give(asked);
  }

  /**
   * Shows where the focused pane now is, if another client moved it from under
   * the person's typing.
   */
  private follow(): void {
    const was = this.pane.peek();
    if (!was || !this.typing(was) || !this.known(was) || this.ended.has(was)) return;
    const slot = this.slots[this.active];
    for (const { session, tabs } of this.model.sessions.peek()) {
      for (const { tab, root } of tabs) {
        if (!panesOf(root).includes(was)) continue;
        if (slot?.session !== session || slot.tab !== tab) {
          this.whole.value = 0;
          this.place({ session, tab, pane: was });
        }
        return;
      }
    }
  }

  private typing(pane: number): boolean {
    const stream = this.streams.of(pane);
    // With no terminal yet, it is about to be given the keyboard.
    return stream ? stream.typedInto() : this.pending === pane;
  }

  /**
   * Whether a pane that the tree of its tab no longer has stays drawn there: one
   * typed in that is for the moment nowhere, or one whose password field keeps
   * it, unless it is to be followed.
   */
  private stays(pane: number): boolean {
    const keeps = !!this.streams.of(pane)?.keeps();
    // Gone to another window: nothing holds it here.
    if (this.model.panes.peek().has(pane) && !this.shows(pane)) return false;
    if (!this.known(pane)) return keeps;
    if (!this.typing(pane)) return keeps;
    const placed = this.model.sessions.peek().some((s) => s.tabs.some((t) => panesOf(t.root).includes(pane)));
    return !placed && !this.ended.has(pane);
  }

  /** The shown session that has the focus. */
  current(): Shown | undefined {
    const focused = this.pane.value;
    return this.drawn.value.find((entry) => panesOf(entry.root).includes(focused));
  }

  /** Puts the target in a slot, if the model knows it. */
  private place({ session, tab, pane }: Target): boolean {
    const found = this.model.sessions.peek().find((s) => s.session === session);
    if (!found) return false;
    const at = pane === undefined ? -1 : found.tabs.findIndex((t) => panesOf(t.root).includes(pane));
    if (pane !== undefined && (at < 0 || !this.known(pane))) return false;
    const chosen = tab ?? found.tabs[at]?.tab;
    const slot = this.slot(session, undefined, chosen);
    // One that is on screen with a pane gone from the model stays as it is.
    const shown = this.slots.findIndex((s) => s.session === session);
    if (!slot) return shown >= 0 && ((this.active = shown), true);
    if (pane !== undefined) this.panes.set(slot.tab, pane);
    this.active = shown >= 0 ? shown : Math.min(this.active, this.slots.length);
    this.slots[this.active] = slot;
    return true;
  }

  /** A slot for one of the session's tabs: `tab`, the one at `at`, or the one last chosen. */
  private slot(session: number, at?: number, tab?: number): Slot | undefined {
    const tabs = this.model.sessions.peek().find((s) => s.session === session)?.tabs;
    if (!tabs) return;
    const here = tabs.filter((t) => prune(t.root!, (p) => this.known(p)));
    const wanted = tab ?? (at === undefined ? this.tabs.get(session) : undefined);
    const chosen = here.find((t) => t.tab === wanted) ?? here[Math.min(at ?? 0, here.length - 1)];
    return chosen && { session, tab: chosen.tab, at: tabs.indexOf(chosen) };
  }

  private known(pane: number): boolean {
    return this.model.panes.peek().has(pane) && this.shows(pane);
  }

  private tabsOf(session: number | undefined) {
    return this.model.sessions.peek().find((s) => s.session === session)?.tabs ?? [];
  }

  private usable(session: Session): boolean {
    return session.tabs.some((tab) => prune(tab.root!, (pane) => this.known(pane)));
  }

  /**
   * What a slot shows. A pane that `stays` is drawn as before, although the
   * tree has it no more.
   */
  private entry(slot: Slot, before: readonly Shown[]): Shown | undefined {
    const known = (pane: number) => this.known(pane);
    const tabs = this.model.sessions.peek().find((s) => s.session === slot.session)?.tabs;
    const at = tabs?.findIndex((t) => t.tab === slot.tab) ?? -1;
    if (at >= 0) slot.at = at;
    let root = at < 0 ? undefined : prune(tabs![at]!.root!, known);
    const old = before.find((e) => e.session === slot.session && e.tab === slot.tab);
    if (old) {
      const now = root ? panesOf(root) : [];
      if (panesOf(old.root).some((pane) => !now.includes(pane) && this.stays(pane))) {
        root = prune(old.root, (pane) => known(pane) || this.stays(pane));
      }
    }
    if (!root) return;
    return old && (old.root === root || equals(NodeSchema, old.root, root)) ? old : { session: slot.session, tab: slot.tab, root };
  }

  /** An entry with the zoomed pane shows that alone. */
  private zoomedIn(entry: Shown, before: readonly Shown[]): Shown {
    const pane = this.whole.peek();
    if (!panesOf(entry.root).includes(pane)) return entry;
    const old = before.find((e) => e.session === entry.session && e.tab === entry.tab);
    if (old && old.root.kind.case === "pane" && old.root.kind.value === pane) return old;
    return { ...entry, root: create(NodeSchema, { weight: 1, kind: { case: "pane", value: pane } }) };
  }

  /** `changed`: by the model, so that the focus stays with its pane if it can. */
  private draw(changed = false): void {
    const before = this.drawn.peek();
    const was = this.pane.peek();
    const old = this.full;
    const full = (this.full = this.slots.flatMap((slot) => this.entry(slot, old) ?? []));
    if (!full.some((entry) => panesOf(entry.root).includes(this.whole.peek()))) this.whole.value = 0;
    const entries = full.map((entry) => this.zoomedIn(entry, before));
    this.active = Math.max(0, Math.min(this.active, entries.length - 1));
    const visible = new Set(entries.flatMap((entry) => panesOf(entry.root)));

    let focused = 0;
    let passed: boolean | undefined;
    /** Without the person's doing, the keyboard goes to no other program. */
    let aside = false;
    const stays = changed && visible.has(was);
    if (stays) this.active = entries.findIndex((entry) => panesOf(entry.root).includes(was));
    const entry = entries[this.active];
    if (entry) {
      const panes = panesOf(entry.root);
      const remembered = this.panes.get(entry.tab);
      if (stays) focused = was;
      else if (changed && was) {
        // Gone from the screen. Only a pane that ended passes the keyboard on,
        // and only if it had it: one that moved had none, or was followed.
        const stream = this.streams.of(was);
        const ended = this.ended.has(was) || !this.known(was);
        passed = ended && (!stream || this.ended.has(was) || stream.hasKeyboard());
        aside = !this.ended.has(was) && !stream?.endedHere();
        focused = this.successor(old, full[this.active]!, was) ?? (remembered && panes.includes(remembered) ? remembered : panes[0]!);
      } else {
        focused = remembered && panes.includes(remembered) ? remembered : panes[0]!;
        // Only the first pane of all is given it unasked.
        if (changed) passed = this.first;
      }
      this.panes.set(entry.tab, focused);
      this.tabs.set(entry.session, entry.tab);
      this.first = false;
      this.panesUsed = [focused, ...this.panesUsed.filter((pane) => pane !== focused && this.known(pane))];
      this.tabsUsed = [entry.tab, ...this.tabsUsed.filter((tab) => tab !== entry.tab)];
    }

    // What left the screen goes to the front, the focused one before the rest.
    const gone = before.flatMap((e) => panesOf(e.root)).sort((a, b) => Number(b === was) - Number(a === was));
    this.recent = [...new Set([...gone, ...this.recent])].filter((p) => !visible.has(p) && this.known(p)).slice(0, RECENT);
    const mounted = [...visible, ...this.recent].sort((a, b) => a - b);

    batch(() => {
      if (entries.length !== before.length || entries.some((e, i) => e !== before[i])) this.drawn.value = entries;
      this.pane.value = focused;
      if (!same(mounted, this.kept.peek())) this.kept.value = mounted;
      if (entry && this.used.peek()[0] !== entry.session) {
        this.used.value = [entry.session, ...this.used.peek().filter((id) => id !== entry.session)];
      }
      // Only with something shown: a host that is away costs nothing.
      if (entry) this.forget(visible);
      this.streams.show(visible, focused);
      if (passed !== undefined) {
        this.give(passed && !aside);
        if (passed && aside) this.card = focused;
      }
      this.onDrawn();
    });
    this.save();
  }

  /** Drops what is kept for panes, tabs and sessions that are gone. */
  private forget(visible: ReadonlySet<number>): void {
    const panes = this.model.panes.peek();
    const sessions = this.model.sessions.peek();
    const ids = new Set(sessions.map((s) => s.session));
    const tabs = new Set(sessions.flatMap((s) => s.tabs.map((t) => t.tab)));
    // One that has ended may still be drawn, for its password field.
    for (const pane of this.ended) if (!panes.has(pane) && !visible.has(pane)) this.ended.delete(pane);
    for (const session of this.tabs.keys()) if (!ids.has(session)) this.tabs.delete(session);
    for (const tab of this.panes.keys()) if (!tabs.has(tab)) this.panes.delete(tab);
    this.tabsUsed = this.tabsUsed.filter((tab) => tabs.has(tab));
    if (this.used.peek().some((id) => !ids.has(id))) this.used.value = this.used.peek().filter((id) => ids.has(id));
  }

  /** The pane of the same tab that has the place `was` had. */
  private successor(before: readonly Shown[], entry: Shown, was: number): number | undefined {
    const old = before.find((e) => e.session === entry.session && e.tab === entry.tab);
    const from = old && layout(old.root).panes.get(was);
    if (!from) return;
    const x = from.x + from.w / 2;
    const y = from.y + from.h / 2;
    for (const [pane, r] of layout(entry.root).panes) if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return pane;
  }

  private give(keyboard: boolean): void {
    this.card = 0;
    this.pending = keyboard ? this.pane.peek() : 0;
    this.turn.value = this.turn.peek() + 1;
  }

  private load(): void {
    const key = this.model.key.peek();
    const { prefix } = this.saves;
    const name = key ? `${prefix}.${key}` : prefix;
    if (name === this.name) return;
    this.name = name;
    this.saved = "";
    let saved: Saved = {};
    try {
      // This page's own, as another may have saved since; a new page has none.
      const value: unknown = JSON.parse(this.stores().map((storage) => storage.getItem(name)).find((held) => held !== null) ?? "{}");
      if (value && typeof value === "object") saved = value;
      // Of this host's other instances nothing is of use any more.
      const host = `${prefix}.${key.slice(0, key.lastIndexOf(".") + 1)}`;
      for (const storage of key ? this.stores() : []) {
        for (const other of Object.keys(storage)) if (other.startsWith(host) && other !== name) storage.removeItem(other);
      }
    } catch {
      // Spoilt, or refused: it starts afresh.
    }
    try {
      this.tabs = new Map(saved.tabs);
      this.panes = new Map(saved.panes);
      this.slots = (saved.slots ?? []).slice(0, 2).map(([session, tab]) => ({ session, tab, at: 0 }));
      this.active = saved.active ?? 0;
    } catch {
      this.slots = [];
    }
    this.recent = [];
    this.full = [];
    this.drawn.value = [];
    this.pane.value = 0;
    // What was saved is taken as far as it still is there.
    this.slots = this.slots.flatMap((slot) => this.slot(slot.session, undefined, slot.tab) ?? []);
  }

  private stores(): Storage[] {
    return this.saves.lasting ? [sessionStorage, localStorage] : [sessionStorage];
  }

  private save(): void {
    if (!this.name || !this.slots.length) return;
    const live = new Set(this.model.sessions.peek().flatMap((s) => s.tabs.map((t) => t.tab)));
    const value = JSON.stringify({
      slots: this.slots.map((s) => [s.session, s.tab]),
      active: this.active,
      tabs: [...this.tabs].filter(([, tab]) => live.has(tab)),
      panes: [...this.panes].filter(([tab]) => live.has(tab)),
    } satisfies Saved);
    if (value === this.saved) return;
    this.saved = value;
    try {
      for (const storage of this.stores()) storage.setItem(this.name, value);
    } catch {
      // Only remembering it is lost.
    }
  }
}
