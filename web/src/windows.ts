// The panes and tabs that are in browser windows of their own: what the page
// that opened them knows (`Windows`), what such a window knows of itself
// (`Own`), and the channel between them. Nothing here polls: a window's going is
// told by the lock it holds, and where there are no locks it is asked for.
import { computed, type ReadonlySignal, signal } from "@preact/signals";

export type Out = { pane: number } | { tab: number };

/** A window's size and place. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * What is said on the channel, of the window `win`. Nothing of a terminal or a
 * login ever is.
 */
export type Message =
  /** `page`: a main page asks, which may not know of a window that waits. */
  | { t: "who"; page?: boolean }
  | { t: "logout" | "login" }
  | { t: "opened" | "splitting" | "close" | "dropped" | "raise" | "front" | "wait" | "free"; key: string; win: string; what: Out }
  | { t: "here"; key: string; win: string; what: Out; panes: number[]; arriving?: boolean; take?: boolean }
  | { t: "bye"; key: string; win: string; what: Out; box?: Box; dock?: boolean; at?: number };

const id = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const isOut = (what: unknown): what is Out => {
  const { pane, tab } = Object(what) as Record<string, unknown>;
  return id(pane) ? tab === undefined : id(tab) && pane === undefined;
};
const isBox = (box: unknown) => ["x", "y", "w", "h"].every((part) => Number.isFinite(Object(box)[part]));
const isName = (name: unknown) => typeof name === "string" && !!name && name.length <= 200;

/** The message, if it has the shape of one. */
function message(data: unknown): Message | undefined {
  const m = Object(data) as Record<string, unknown>;
  switch (m.t) {
    case "who":
    case "logout":
    case "login":
      return m as Message;
    case "opened":
    case "splitting":
    case "close":
    case "dropped":
    case "raise":
    case "front":
    case "wait":
    case "free":
    case "here":
    case "bye":
      if (!isName(m.key) || !isName(m.win) || !isOut(m.what)) return;
      if (m.t === "here" && !(Array.isArray(m.panes) && m.panes.length <= 256 && m.panes.every(id))) return;
      if (m.t === "bye" && ((m.box !== undefined && !isBox(m.box)) || (m.at !== undefined && !id(m.at)))) return;
      return m as Message;
  }
}

export interface Channel {
  postMessage(data: unknown): void;
  // A `BroadcastChannel`, or a test's.
  onmessage: ((event: any) => void) | null;
}

/** The one channel of a page. */
export class Bus {
  private readonly heard: ((message: Message) => void)[] = [];

  constructor(private readonly channel: Channel) {
    channel.onmessage = ({ data, origin }: { data: unknown; origin?: string }) => {
      if (origin && origin !== globalThis.location?.origin) return;
      const known = message(data);
      if (known) for (const hear of this.heard) hear(known);
    };
  }

  post(message: Message): void {
    this.channel.postMessage(message);
  }

  on(hear: (message: Message) => void): void {
    this.heard.push(hear);
  }
}

export interface Popup {
  readonly closed: boolean;
  readonly location: { href: string };
  focus(): void;
  close(): void;
}

/** What of the browser the windows are made of. */
export interface Env {
  /** Missing on a plain http address other than the host's own. */
  locks?: Pick<LockManager, "request" | "query">;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  open(url: string, name: string, features: string): Popup | null;
  hasFocus(): boolean;
  /** An id for a window that is about to be opened. */
  newId(): string;
  /** This window's own id, which a reload keeps. */
  self(): string;
  close(): void;
  focus(): void;
  /** Where a window for it would go: its size and place on screen now. */
  box(what: Out): Box | undefined;
}

const nameOf = (what: Out) => ("pane" in what ? `p${what.pane}` : `t${what.tab}`);
const outNamed = (name: string): Out => (name[0] === "p" ? { pane: Number(name.slice(1)) } : { tab: Number(name.slice(1)) });
const idOf = (key: string, what: Out) => `${key}.${nameOf(what)}`;
/** Held by a window for as long as it is there. */
const lockName = (key: string, win: string) => `foo.out.${key}.${win}`;
/** Held by the window that has what it was opened for: another of the same waits. */
const claimName = (key: string, what: Out) => `foo.has.${idOf(key, what)}`;

/** Which pane or tab `#pane=N` or `#tab=N` asks for. */
export function outOf(hash: string): Out | undefined {
  const asked = new URLSearchParams(hash.slice(1));
  for (const kind of ["pane", "tab"] as const) {
    const n = asked.get(kind) ?? "";
    if (/^[1-9]\d{0,9}$/.test(n)) return kind === "pane" ? { pane: Number(n) } : { tab: Number(n) };
  }
}

/** A window heard to be going has this long to be back, as a reload is. */
const GRACE_MS = 2_000;
/** For a window to answer a question, or to say that it came to the front. */
const ANSWER_MS = 1_000;
const FRONT_MS = 500;
/** For a window to say that it has loaded, before it is taken not to have. */
const LOADS_MS = 15_000;
const SAVED = "foo.windows";

interface Saved {
  out?: [string, string, string][];
  closed?: [string, string][];
  boxes?: Record<string, Box>;
}

interface Entry {
  win: string;
  key: string;
  what: Out;
  /** As the window told them, or what it was opened for. */
  panes: readonly number[];
  /** What its tab held when it said it would split: what is new there is its. */
  base?: ReadonlySet<number>;
  /** Opened by this page, which may so find it again by its name. */
  mine: boolean;
  /** Not heard of since this page was loaded. */
  unsure?: boolean;
  watching?: boolean;
  /** Runs out unless it is heard of. */
  going?: ReturnType<typeof setTimeout>;
}

/** The host's panes, as `Windows` needs them. Reading them subscribes. */
export interface Panes {
  /** What saved windows go under; "" while nothing is known. */
  scope: ReadonlySignal<string>;
  has(what: Out): boolean;
  ofTab(tab: number): readonly number[];
  tabOf(pane: number): number | undefined;
}

export class Windows {
  private readonly entries = new Map<string, Entry>();
  private readonly popups = new Map<string, Popup>();
  private readonly boxes = new Map<string, Box>();
  private gone = new Map<string, { key: string; what: Out }>();
  private readonly changed = signal(0);
  private raised?: { id: string; timer: ReturnType<typeof setTimeout> };
  /** Called when a window would not come to the front. */
  refused = () => {};
  /** Called when a window that this page opened was asked to give `pane` back. */
  docked = (_pane: number) => {};
  /** Whether the keyboard here is in one of these, so that typing goes there. */
  typing = (_panes: readonly number[]) => false;
  /** Windows that came late, and wait for the keyboard to leave their panes. */
  private readonly waiting = new Map<string, Entry>();
  /** Open elsewhere now. */
  readonly out: ReadonlySignal<readonly Out[]>;
  /** Were open before the reload. */
  readonly closed: ReadonlySignal<readonly Out[]>;
  /** The panes that are in other windows. */
  readonly hidden: ReadonlySignal<ReadonlySet<number>>;

  constructor(
    private readonly env: Env,
    private readonly bus: Bus,
    private readonly panes: Panes,
  ) {
    const here = <T extends { key: string; what: Out }>(all: ReadonlyMap<string, T>) => {
      this.changed.value;
      const scope = panes.scope.value;
      return [...all.values()].filter((entry) => entry.key === scope);
    };
    this.out = computed(() => here(this.entries).map((entry) => entry.what));
    this.closed = computed(() => here(this.gone).map((entry) => entry.what).filter((what) => panes.has(what)));
    let last: ReadonlySet<number> = new Set();
    this.hidden = computed(() => {
      const entries = here(this.entries);
      const alone = this.alone(entries);
      const now = new Set(entries.flatMap((entry) => this.panesOf(entry, alone)));
      if (now.size !== last.size || [...now].some((pane) => !last.has(pane))) last = now;
      return last;
    });
    this.load();
    bus.on((m) => this.hear(m));
    bus.post({ t: "who", page: true });
  }

  /** The panes that have windows of panes: a tab's window leaves them be. */
  private alone(entries: readonly Entry[]): ReadonlySet<number> {
    return new Set(entries.flatMap((entry) => ("pane" in entry.what ? this.panesOf(entry) : [])));
  }

  private panesOf({ what, panes, base }: Entry, alone?: ReadonlySet<number>): number[] {
    if ("tab" in what) {
      // What the host has not told of yet is where the window says.
      const untold = panes.filter((pane) => this.panes.tabOf(pane) === undefined);
      return [...this.panes.ofTab(what.tab).filter((pane) => !alone?.has(pane)), ...untold];
    }
    const tab = base && this.panes.tabOf(panes[0] ?? what.pane);
    const split = tab === undefined ? [] : this.panes.ofTab(tab).filter((pane) => !base!.has(pane));
    return [...panes, ...split];
  }

  /** The window that has `what`: for a pane, its own before that of its tab. */
  private find(what: Out): [string, Entry] | undefined {
    const scope = this.panes.scope.peek();
    const all = [...this.entries].filter(([, entry]) => entry.key === scope);
    if ("tab" in what) return all.find(([, entry]) => "tab" in entry.what && entry.what.tab === what.tab);
    const has = ([, entry]: [string, Entry]) => this.panesOf(entry).includes(what.pane);
    return all.find((pair) => "pane" in pair[1].what && has(pair)) ?? all.find(has);
  }

  /** False: the browser blocked it. Call it in the event that asks for it. */
  undock(what: Out): boolean {
    const key = this.panes.scope.peek();
    if (!key) return false;
    if (this.find(what)) return this.raise(what), true;
    const place = idOf(key, what);
    const box = this.boxes.get(place) ?? this.env.box(what);
    const size = box && `,width=${Math.round(box.w)},height=${Math.round(box.h)},left=${Math.round(box.x)},top=${Math.round(box.y)}`;
    const url = `${globalThis.location?.pathname ?? "/"}#${"pane" in what ? `pane=${what.pane}` : `tab=${what.tab}`}`;
    const win = this.env.newId();
    const popup = this.env.open(url, `foo-${win}`, `popup${size ?? ""}`);
    if (!popup) return false;
    // A tab takes the windows of its panes into its own.
    if ("tab" in what) {
      for (const pane of this.panes.ofTab(what.tab)) {
        const other = this.find({ pane });
        if (other && "pane" in other[1].what) this.close(...other);
      }
    }
    // Asked for again: one that waits for it is done with.
    const wanted = "pane" in what ? [what.pane] : this.panes.ofTab(what.tab);
    for (const [name, late] of this.waiting) {
      if (late.key !== key || !this.panesOf(late).some((pane) => wanted.includes(pane))) continue;
      this.waiting.delete(name);
      this.close(name, late);
    }
    const name = `${key}.${win}`;
    this.popups.set(name, popup);
    const entry: Entry = { win, key, what, panes: "pane" in what ? [what.pane] : [], mine: true };
    this.entries.set(name, entry);
    this.gone.delete(place);
    // One that never says it has loaded, as a crashed one, is not waited for.
    this.leaving(name, entry, LOADS_MS);
    this.bus.post({ t: "opened", key, win, what });
    this.save();
    return true;
  }

  /** Closes the window that has `what`, and its panes are back at once. */
  dock(what: Out): void {
    const found = this.find(what);
    if (found) this.close(...found);
  }

  private close(name: string, { key, win, what }: Entry): void {
    this.bus.post({ t: "close", key, win, what });
    this.popups.get(name)?.close();
    this.drop(name);
  }

  /** Brings its window forward; false if there is no hand on it from here. */
  raise(what: Out): boolean {
    const [name, entry] = this.find(what) ?? [];
    if (!name || !entry) return false;
    const { key, win } = entry;
    let popup = this.popups.get(name);
    if (!popup && entry.mine) {
      popup = this.env.open("", `foo-${win}`, "") ?? undefined;
      // Not found by its name, which made an empty one.
      if (popup?.location.href === "about:blank") popup = void popup.close();
      if (popup) this.popups.set(name, popup);
    }
    if (popup?.closed) return this.drop(name), false;
    popup?.focus();
    this.bus.post({ t: "raise", key, win, what: entry.what });
    clearTimeout(this.raised?.timer);
    const timer = setTimeout(() => {
      this.raised = undefined;
      if (this.entries.has(name) && this.env.hasFocus()) this.refused();
    }, FRONT_MS);
    this.raised = { id: name, timer };
    if (!this.env.locks) this.ask();
    return !!popup;
  }

  /** Opens again what a reload found closed; false at the first the browser blocks. */
  reopen(): boolean {
    return this.closed.peek().every((what) => this.undock(what));
  }

  dismiss(): void {
    this.gone.clear();
    this.save();
  }

  /** The page has the focus again. */
  focused(): void {
    for (const [name, popup] of this.popups) if (popup.closed) this.drop(name);
    if (!this.env.locks && this.entries.size) this.ask();
  }

  /** The keyboard has moved: a window that waited for it to may now have its panes. */
  moved(): void {
    for (const [name, late] of this.waiting) {
      if (this.typing(this.panesOf(late))) continue;
      this.waiting.delete(name);
      this.bus.post({ t: "free", key: late.key, win: late.win, what: late.what });
    }
  }

  /** This page is going: what waits for it no longer has to. */
  unload(): void {
    for (const { key, win, what } of this.waiting.values()) this.bus.post({ t: "free", key, win, what });
    this.waiting.clear();
  }

  /** The focus went elsewhere, as to a window that was raised. */
  blurred(): void {
    clearTimeout(this.raised?.timer);
  }

  private ask(): void {
    for (const [name, entry] of this.entries) this.leaving(name, entry, ANSWER_MS);
    this.bus.post({ t: "who", page: true });
  }

  private hear(m: Message): void {
    if (!("key" in m) || m.t === "raise" || m.t === "free") return;
    const name = `${m.key}.${m.win}`;
    const entry = this.entries.get(name);
    switch (m.t) {
      case "opened":
      case "here": {
        const found = entry ?? { win: m.win, key: m.key, what: m.what, panes: "pane" in m.what ? [m.what.pane] : [], mine: this.popups.has(name) };
        // One that comes after its pane was given back does not take it from under what is typed.
        if (m.t === "here" && !m.take && (this.waiting.has(name) || (!entry && m.arriving))) {
          const late = { ...found, panes: m.panes };
          if (this.typing(this.panesOf(late))) {
            this.waiting.set(name, late);
            return this.bus.post({ t: "wait", key: m.key, win: m.win, what: m.what });
          }
        }
        // It may have been told to wait before this was said.
        if (this.waiting.delete(name) && m.t === "here" && !m.take) this.bus.post({ t: "free", key: m.key, win: m.win, what: m.what });
        this.entries.set(name, found);
        this.gone.delete(idOf(m.key, m.what));
        if (m.t === "here") {
          clearTimeout(found.going);
          found.going = found.base = undefined;
          found.unsure = false;
          found.panes = m.panes;
          this.watch(name, found);
        } else {
          // The page that opened it may be gone before it has loaded.
          this.leaving(name, found, LOADS_MS);
        }
        return this.save();
      }
      case "splitting": {
        const tab = entry && this.panes.tabOf(entry.panes[0] ?? 0);
        if (tab === undefined) return;
        entry!.base = new Set(this.panes.ofTab(tab));
        // What is split off is then its own from the first the host tells of it.
        this.changed.value = this.changed.peek() + 1;
        return;
      }
      // Another page is typed in.
      case "wait":
        return this.drop(name);
      case "close":
        this.waiting.delete(name);
        this.popups.get(name)?.close();
        return this.drop(name);
      case "dropped":
        return this.drop(name);
      case "bye":
        this.waiting.delete(name);
        if (!entry) return;
        if (m.box) this.boxes.set(idOf(m.key, m.what), m.box);
        if (m.dock) {
          this.drop(name);
          const { at } = m;
          if (!entry.mine || !at || m.key !== this.panes.scope.peek()) return;
          // Firefox gives no element the keyboard while the other window is still there.
          if (!this.env.locks) return this.docked(at);
          void this.env.locks.request(lockName(entry.key, entry.win), { mode: "shared" }, () => this.docked(at));
          return;
        }
        if (this.popups.get(name)?.closed) return this.drop(name);
        this.leaving(name, entry, GRACE_MS);
        return this.save();
      case "front":
        if (this.raised?.id === name) clearTimeout(this.raised.timer);
    }
  }

  /** The browser grants the lock when the window that holds it has gone. */
  private watch(name: string, entry: Entry): void {
    if (entry.watching || !this.env.locks) return;
    entry.watching = true;
    void this.env.locks.request(lockName(entry.key, entry.win), { mode: "shared" }, () => {
      entry.watching = false;
      if (this.entries.get(name) !== entry) return;
      if (this.popups.get(name)?.closed) this.drop(name);
      else this.leaving(name, entry, GRACE_MS);
    });
  }

  private leaving(name: string, entry: Entry, ms: number): void {
    entry.going ??= setTimeout(() => this.drop(name), ms);
  }

  /** Its panes are back in this page. */
  private drop(name: string): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    clearTimeout(entry.going);
    // A slow one may yet be heard of.
    if (this.popups.get(name)?.closed) this.popups.delete(name);
    this.entries.delete(name);
    if (entry.unsure) this.gone.set(idOf(entry.key, entry.what), { key: entry.key, what: entry.what });
    // Other pages may know of it only from hearsay.
    if (entry.mine) this.bus.post({ t: "dropped", key: entry.key, win: entry.win, what: entry.what });
    this.save();
  }

  private save(): void {
    this.changed.value = this.changed.peek() + 1;
    // Where windows of what is gone were. Not while the host has told nothing.
    const scope = this.panes.scope.peek();
    for (const place of scope ? this.boxes.keys() : []) {
      const what = outNamed(place.slice(scope.length + 1));
      if (!place.startsWith(`${scope}.`) || !isOut(what) || !this.panes.has(what)) this.boxes.delete(place);
    }
    try {
      this.env.storage.setItem(
        SAVED,
        JSON.stringify({
          out: [...this.entries.values()].filter((entry) => entry.mine).map((e): [string, string, string] => [e.key, nameOf(e.what), e.win]),
          closed: [...this.gone.values()].map(({ key, what }): [string, string] => [key, nameOf(what)]),
          boxes: Object.fromEntries(this.boxes),
        } satisfies Saved),
      );
    } catch {
      // Only remembering it is lost.
    }
  }

  /** What this page had open before it was reloaded. */
  private load(): void {
    let out: [string, Out, string][] = [];
    try {
      const saved = Object(JSON.parse(this.env.storage.getItem(SAVED) ?? "{}")) as Saved;
      out = (saved.out ?? []).map(([key, name, win]): [string, Out, string] => [key, outNamed(name), win]).filter(([, what, win]) => isOut(what) && isName(win));
      for (const [key, name] of saved.closed ?? []) {
        const what = outNamed(name);
        if (isOut(what)) this.gone.set(idOf(key, what), { key, what });
      }
      for (const [name, box] of Object.entries(saved.boxes ?? {})) if (isBox(box)) this.boxes.set(name, box);
    } catch {
      // Spoilt, or refused.
    }
    for (const [key, what, win] of out) {
      this.entries.set(`${key}.${win}`, { win, key, what, panes: "pane" in what ? [what.pane] : [], mine: true, unsure: true });
    }
    if (!out.length) return;
    const unsure = () => [...this.entries].filter(([, entry]) => entry.unsure);
    if (!this.env.locks) {
      for (const [name, entry] of unsure()) this.leaving(name, entry, ANSWER_MS);
      return;
    }
    void this.env.locks.query().then(({ held }) => {
      for (const [name, entry] of unsure()) {
        const lock = lockName(entry.key, entry.win);
        if (!held?.some((h) => h.name === lock && h.mode === "exclusive")) this.drop(name);
        else this.watch(name, entry);
      }
    });
  }
}

/** What a window of its own holds, and what it says of it. */
export class Own {
  /**
   * "elsewhere": another window has it already. "waiting": the main page is
   * typed in where this would take it from. "gone": the host has it no more.
   */
  readonly state = signal<"open" | "elsewhere" | "waiting" | "gone">("open");
  /** Its panes: the one it was opened for, and those split off it here. */
  readonly panes = signal<ReadonlySet<number>>(new Set());
  /** For a tab's window: what windows of panes have, which it leaves to them. */
  readonly away = signal<ReadonlySet<number>>(new Set());
  private readonly others = new Map<string, { panes: number[]; watching?: boolean; going?: ReturnType<typeof setTimeout> }>();
  private key = "";
  private release?: () => void;
  private unclaim?: () => void;
  private held = false;
  private readonly saved: string;
  private readonly win: string;

  constructor(
    readonly what: Out,
    private readonly env: Env,
    private readonly bus: Bus,
  ) {
    this.saved = `foo.own.${nameOf(what)}`;
    this.win = env.self();
    if ("pane" in what) this.panes.value = new Set([what.pane]);
    bus.on((m) => this.hear(m));
  }

  /** Whether the pane, in the tab `tab`, is shown here. */
  shows(pane: number, tab: number | undefined): boolean {
    return "tab" in this.what ? tab === this.what.tab && !this.away.value.has(pane) : this.panes.value.has(pane);
  }

  /** The host's panes and the tab of each are as told, with the keyboard at `focused`. */
  settle(panes: ReadonlyMap<number, number>, focused: number): void {
    if (this.state.peek() === "gone") return;
    const { what } = this;
    if ("tab" in what) {
      if (![...panes.values()].includes(what.tab)) this.end();
      return;
    }
    const here = [...panes.keys()].filter((pane) => this.panes.peek().has(pane));
    if (!here.length) return this.end();
    // One that another client moved to another tab goes back to the main page.
    const kept = panes.get(here.includes(focused) ? focused : here[0]!);
    for (const pane of here) if (panes.get(pane) !== kept) this.drop(pane);
  }

  /** The host's panes are known, under `key`. */
  listed(key: string): void {
    if (!key || key === this.key || this.state.peek() === "gone") return;
    let saved: { key?: string; panes?: unknown } = {};
    try {
      saved = Object(JSON.parse(this.env.storage.getItem(this.saved) ?? "{}"));
    } catch {
      // Spoilt, or refused.
    }
    // Numbered anew, the pane of this number is another.
    const before = this.key || saved.key;
    if (before && before !== key) return this.end();
    this.key = key;
    if (Array.isArray(saved.panes) && saved.panes.length && saved.panes.every(id)) this.panes.value = new Set(saved.panes);
    this.save();
    void this.hold();
  }

  add(pane: number): void {
    this.panes.value = new Set(this.panes.peek()).add(pane);
    this.tell();
  }

  /** One that goes back to the main page. */
  drop(pane: number): void {
    const panes = new Set(this.panes.peek());
    if (!panes.delete(pane)) return;
    this.panes.value = panes;
    if ("pane" in this.what && this.what.pane === pane) this.unclaim?.();
    this.tell();
  }

  /** Before a shell is split off here, so that the main page does not show it. */
  splitting(): void {
    if (this.key) this.bus.post({ t: "splitting", key: this.key, win: this.win, what: this.what });
  }

  /**
   * Says what is here, if the split came to nothing or not; `how` it is new:
   * unasked for, as on loading, or taken by the person.
   */
  tell(how?: "arriving" | "take"): void {
    this.save();
    if (!this.key || !this.held || this.state.peek() === "waiting") return;
    this.bus.post({ t: "here", key: this.key, win: this.win, what: this.what, panes: [...this.panes.peek()], ...(how && { [how]: true }) });
  }

  /** The person asks for a waiting window's panes here. */
  take(): void {
    if (this.state.peek() !== "waiting") return;
    this.state.value = "open";
    this.tell("take");
  }

  /** The window is going, perhaps to be back; `dock`, as it was asked to, and for `at`. */
  leaving(dock = false, at?: number): void {
    if (!this.key || !this.held) return;
    const box = this.env.box(this.what);
    this.bus.post({ t: "bye", key: this.key, win: this.win, what: this.what, box, ...(dock && { dock }), ...(at && { at }) });
  }

  /** `at`: the pane that the person asked to have back in the main page. */
  dock(at?: number): void {
    this.leaving(true, at);
    this.env.close();
  }

  /** This window has come to the front. */
  came(): void {
    if (this.key && this.held) this.bus.post({ t: "front", key: this.key, win: this.win, what: this.what });
  }

  /** The host has none of it any more. */
  end(): void {
    this.state.value = "gone";
    this.unclaim?.();
    this.release?.();
  }

  private save(): void {
    if (!this.key) return;
    try {
      this.env.storage.setItem(this.saved, JSON.stringify({ key: this.key, panes: [...this.panes.peek()] }));
    } catch {
      // Only remembering it is lost.
    }
  }

  /** What it was opened for is claimed first, then the window's own lock. */
  private async hold(): Promise<void> {
    const { locks } = this.env;
    const ended = () => this.state.peek() === "gone";
    const got = () => {
      if (ended()) return false;
      // Before it is told of, so that whoever hears may wait on the lock.
      void locks?.request(lockName(this.key, this.win), {}, () => new Promise<void>((resolve) => (this.release = resolve)));
      this.held = true;
      this.state.value = "open";
      this.tell("arriving");
      // The windows of panes say what they have, which this is to leave to them.
      this.bus.post({ t: "who" });
      return true;
    };
    // One that has let its pane go has nothing to claim.
    if (!locks || ("pane" in this.what && !this.panes.peek().has(this.what.pane))) return void got();
    const claim = (now: boolean): void =>
      void locks.request(claimName(this.key, this.what), now ? { ifAvailable: true } : {}, (lock) => {
        if (!lock) {
          this.state.value = "elsewhere";
          return claim(false);
        }
        if (!got()) return;
        return new Promise<void>((resolve) => (this.unclaim = resolve));
      });
    claim(true);
  }

  private hear(m: Message): void {
    if (m.t === "who") {
      if (this.state.peek() === "open") return this.tell();
      // The page it waited for may be gone: it says that it is there again.
      if (!m.page || this.state.peek() !== "waiting") return;
      this.state.value = "open";
      return this.tell("arriving");
    }
    if (!("key" in m) || m.key !== this.key) return;
    if (m.win !== this.win) {
      if (!("pane" in m.what)) return;
      return "tab" in this.what ? this.heed(m) : this.yieldTo(m);
    }
    if (m.t === "close") this.env.close();
    else if (m.t === "wait") {
      if (this.state.peek() === "open") this.state.value = "waiting";
    } else if (m.t === "free") {
      if (this.state.peek() !== "waiting") return;
      this.state.value = "open";
      this.tell("arriving");
    }
    else if (m.t === "raise") {
      this.env.focus();
      if (this.env.hasFocus()) this.came();
    }
  }

  /**
   * A pane split off in another window, which the main page undocked before it
   * had heard of that: this window is the later, and leaves it there.
   */
  private yieldTo(m: Extract<Message, { win: string }>): void {
    if (m.t !== "here" || !("pane" in this.what) || !("pane" in m.what) || this.state.peek() !== "open" || !this.held) return;
    const { pane } = this.what;
    if (m.what.pane === pane || !m.panes.includes(pane) || !this.panes.peek().has(pane)) return;
    this.drop(pane);
    if (!this.panes.peek().size) this.dock();
  }

  /** What a tab's window hears of the window of a pane. */
  private heed(m: Extract<Message, { win: string }>): void {
    const other = this.others.get(m.win);
    if (m.t === "here") {
      const now = other ?? { panes: [] };
      clearTimeout(now.going);
      now.going = undefined;
      now.panes = m.panes;
      this.others.set(m.win, now);
      this.watch(m.win);
      this.left();
    } else if (m.t === "close" || m.t === "dropped" || m.t === "wait" || (m.t === "bye" && m.dock)) this.forget(m.win);
    else if (m.t === "bye" && other) other.going ??= setTimeout(() => this.forget(m.win), GRACE_MS);
  }

  private watch(win: string): void {
    const other = this.others.get(win);
    if (!other || other.watching || !this.env.locks) return;
    other.watching = true;
    void this.env.locks.request(lockName(this.key, win), { mode: "shared" }, () => {
      other.watching = false;
      if (this.others.get(win) === other) other.going ??= setTimeout(() => this.forget(win), GRACE_MS);
    });
  }

  private forget(win: string): void {
    clearTimeout(this.others.get(win)?.going);
    if (this.others.delete(win)) this.left();
  }

  private left(): void {
    const now = new Set([...this.others.values()].flatMap((other) => other.panes));
    const was = this.away.peek();
    if (now.size !== was.size || [...now].some((pane) => !was.has(pane))) this.away.value = now;
  }
}
