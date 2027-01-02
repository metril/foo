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

/** What is said on the channel. Nothing of a terminal or a login ever is. */
export type Message =
  | { t: "who" }
  | { t: "logout" | "login" }
  | { t: "opened" | "splitting" | "close" | "dropped" | "raise" | "front"; key: string; what: Out }
  | { t: "here"; key: string; what: Out; panes: number[] }
  | { t: "bye"; key: string; what: Out; box?: Box; dock?: boolean };

const id = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const isOut = (what: unknown): what is Out => {
  const { pane, tab } = Object(what) as Record<string, unknown>;
  return id(pane) ? tab === undefined : id(tab) && pane === undefined;
};
const isBox = (box: unknown) => ["x", "y", "w", "h"].every((part) => Number.isFinite(Object(box)[part]));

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
    case "here":
    case "bye":
      if (typeof m.key !== "string" || !m.key || m.key.length > 200 || !isOut(m.what)) return;
      if (m.t === "here" && !(Array.isArray(m.panes) && m.panes.length <= 256 && m.panes.every(id))) return;
      if (m.t === "bye" && m.box !== undefined && !isBox(m.box)) return;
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
  close(): void;
  focus(): void;
  /** Where a window for it would go: its size and place on screen now. */
  box(what: Out): Box | undefined;
}

const nameOf = (what: Out) => ("pane" in what ? `p${what.pane}` : `t${what.tab}`);
const outNamed = (name: string): Out => (name[0] === "p" ? { pane: Number(name.slice(1)) } : { tab: Number(name.slice(1)) });
const idOf = (key: string, what: Out) => `${key}.${nameOf(what)}`;
const lockName = (key: string, what: Out) => `foo.out.${idOf(key, what)}`;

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
  out?: [string, string][];
  closed?: [string, string][];
  boxes?: Record<string, Box>;
}

interface Entry {
  key: string;
  what: Out;
  /** As the window told them. */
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
      const now = new Set(here(this.entries).flatMap((entry) => this.panesOf(entry)));
      if (now.size !== last.size || [...now].some((pane) => !last.has(pane))) last = now;
      return last;
    });
    this.load();
    bus.on((m) => this.hear(m));
    bus.post({ t: "who" });
  }

  private panesOf({ what, panes, base }: Entry): number[] {
    if ("tab" in what) return [...this.panes.ofTab(what.tab), ...panes];
    const tab = base && this.panes.tabOf(panes[0] ?? what.pane);
    const split = tab === undefined ? [] : this.panes.ofTab(tab).filter((pane) => !base!.has(pane));
    return [...(panes.length ? panes : [what.pane]), ...split];
  }

  /** The window that has this pane, if one has. */
  holding(pane: number): Out | undefined {
    const scope = this.panes.scope.peek();
    for (const entry of this.entries.values()) {
      if (entry.key === scope && this.panesOf(entry).includes(pane)) return entry.what;
    }
  }

  /** False: the browser blocked it. Call it in the event that asks for it. */
  undock(what: Out): boolean {
    const key = this.panes.scope.peek();
    if (!key) return false;
    const name = idOf(key, what);
    if (this.entries.has(name)) return this.raise(what), true;
    const box = this.boxes.get(name) ?? this.env.box(what);
    const size = box && `,width=${Math.round(box.w)},height=${Math.round(box.h)},left=${Math.round(box.x)},top=${Math.round(box.y)}`;
    const url = `${globalThis.location?.pathname ?? "/"}#${"pane" in what ? `pane=${what.pane}` : `tab=${what.tab}`}`;
    const popup = this.env.open(url, `foo-${name}`, `popup${size ?? ""}`);
    if (!popup) return false;
    // A tab takes the windows of its panes into its own.
    if ("tab" in what) {
      for (const pane of this.panes.ofTab(what.tab)) {
        const other = this.entries.get(idOf(key, { pane }));
        if (other) this.dock(other.what);
      }
    }
    this.popups.set(name, popup);
    const entry: Entry = { key, what, panes: "pane" in what ? [what.pane] : [], mine: true };
    this.entries.set(name, entry);
    this.gone.delete(name);
    // One that never says it has loaded, as a crashed one, is not waited for.
    this.leaving(name, entry, LOADS_MS);
    this.bus.post({ t: "opened", key, what });
    this.save();
    return true;
  }

  /** Closes the window, and its panes are back at once. */
  dock(what: Out): void {
    const key = this.panes.scope.peek();
    const name = idOf(key, what);
    this.bus.post({ t: "close", key, what });
    this.popups.get(name)?.close();
    this.drop(name);
  }

  /** Brings its window forward; false if there is no hand on it from here. */
  raise(what: Out): boolean {
    const key = this.panes.scope.peek();
    const name = idOf(key, what);
    const entry = this.entries.get(name);
    if (!entry) return false;
    let popup = this.popups.get(name);
    if (!popup && entry.mine) {
      popup = this.env.open("", `foo-${name}`, "") ?? undefined;
      // Not found by its name, which made an empty one.
      if (popup?.location.href === "about:blank") popup = void popup.close();
      if (popup) this.popups.set(name, popup);
    }
    if (popup?.closed) return this.drop(name), false;
    popup?.focus();
    this.bus.post({ t: "raise", key, what });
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

  /** The focus went elsewhere, as to a window that was raised. */
  blurred(): void {
    clearTimeout(this.raised?.timer);
  }

  private ask(): void {
    for (const [name, entry] of this.entries) this.leaving(name, entry, ANSWER_MS);
    this.bus.post({ t: "who" });
  }

  private hear(m: Message): void {
    if (!("key" in m) || m.t === "raise") return;
    const name = idOf(m.key, m.what);
    const entry = this.entries.get(name);
    switch (m.t) {
      case "opened":
      case "here": {
        const found = entry ?? { key: m.key, what: m.what, panes: "pane" in m.what ? [m.what.pane] : [], mine: this.popups.has(name) };
        this.entries.set(name, found);
        this.gone.delete(name);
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
      case "close":
        this.popups.get(name)?.close();
        return this.drop(name);
      case "dropped":
        return this.drop(name);
      case "bye":
        if (!entry) return;
        if (m.box) this.boxes.set(name, m.box);
        if (m.dock || this.popups.get(name)?.closed) return this.drop(name);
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
    void this.env.locks.request(lockName(entry.key, entry.what), { mode: "shared" }, () => {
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
    if (entry.unsure) this.gone.set(name, { key: entry.key, what: entry.what });
    // Other pages may know of it only from hearsay.
    if (entry.mine) this.bus.post({ t: "dropped", key: entry.key, what: entry.what });
    this.save();
  }

  private save(): void {
    this.changed.value = this.changed.peek() + 1;
    const pairs = (all: Iterable<{ key: string; what: Out }>) => [...all].map(({ key, what }): [string, string] => [key, nameOf(what)]);
    try {
      this.env.storage.setItem(
        SAVED,
        JSON.stringify({
          out: pairs([...this.entries.values()].filter((entry) => entry.mine)),
          closed: pairs(this.gone.values()),
          boxes: Object.fromEntries(this.boxes),
        } satisfies Saved),
      );
    } catch {
      // Only remembering it is lost.
    }
  }

  /** What this page had open before it was reloaded. */
  private load(): void {
    let out: [string, Out][] = [];
    try {
      const saved = Object(JSON.parse(this.env.storage.getItem(SAVED) ?? "{}")) as Saved;
      const read = (pairs: Saved["out"]) => (pairs ?? []).map(([key, name]): [string, Out] => [key, outNamed(name)]).filter(([, what]) => isOut(what));
      out = read(saved.out);
      for (const [key, what] of read(saved.closed)) this.gone.set(idOf(key, what), { key, what });
      for (const [name, box] of Object.entries(saved.boxes ?? {})) if (isBox(box)) this.boxes.set(name, box);
    } catch {
      // Spoilt, or refused.
    }
    for (const [key, what] of out) {
      this.entries.set(idOf(key, what), { key, what, panes: "pane" in what ? [what.pane] : [], mine: true, unsure: true });
    }
    if (!out.length) return;
    const unsure = () => [...this.entries].filter(([, entry]) => entry.unsure);
    if (!this.env.locks) {
      for (const [name, entry] of unsure()) this.leaving(name, entry, ANSWER_MS);
      return;
    }
    void this.env.locks.query().then(({ held }) => {
      for (const [name, entry] of unsure()) {
        const lock = lockName(entry.key, entry.what);
        if (!held?.some((h) => h.name === lock && h.mode === "exclusive")) this.drop(name);
        else this.watch(name, entry);
      }
    });
  }
}

/** What a window of its own holds, and what it says of it. */
export class Own {
  /** "elsewhere": another window has it already. "gone": the host has it no more. */
  readonly state = signal<"open" | "elsewhere" | "gone">("open");
  /** Its panes: the one it was opened for, and those split off it here. */
  readonly panes = signal<ReadonlySet<number>>(new Set());
  private key = "";
  private release?: () => void;
  private held = false;
  private readonly saved: string;

  constructor(
    readonly what: Out,
    private readonly env: Env,
    private readonly bus: Bus,
  ) {
    this.saved = `foo.own.${nameOf(what)}`;
    if ("pane" in what) this.panes.value = new Set([what.pane]);
    bus.on((m) => this.hear(m));
  }

  /** Whether the pane, in the tab `tab`, is shown here. */
  shows(pane: number, tab: number | undefined): boolean {
    return "tab" in this.what ? tab === this.what.tab : this.panes.value.has(pane);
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
    this.tell();
  }

  /** Before a shell is split off here, so that the main page does not show it. */
  splitting(): void {
    if (this.key) this.bus.post({ t: "splitting", key: this.key, what: this.what });
  }

  /** Says what is here, if the split came to nothing or not. */
  tell(): void {
    this.save();
    if (this.key && this.held) this.bus.post({ t: "here", key: this.key, what: this.what, panes: [...this.panes.peek()] });
  }

  /** The window is going, perhaps to be back. */
  leaving(dock = false): void {
    if (this.key && this.held) this.bus.post({ t: "bye", key: this.key, what: this.what, box: this.env.box(this.what), ...(dock && { dock }) });
  }

  dock(): void {
    this.leaving(true);
    this.env.close();
  }

  /** This window has come to the front. */
  came(): void {
    if (this.key && this.held) this.bus.post({ t: "front", key: this.key, what: this.what });
  }

  /** The host has none of it any more. */
  end(): void {
    this.state.value = "gone";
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

  /** The lock is held for as long as the window is there. */
  private async hold(): Promise<void> {
    const { locks } = this.env;
    const ended = () => this.state.peek() === "gone";
    const got = () => {
      if (ended()) return false;
      this.held = true;
      this.state.value = "open";
      this.tell();
      return true;
    };
    if (!locks) return void got();
    const name = lockName(this.key, this.what);
    const { held } = await locks.query();
    if (ended()) return;
    if (held?.some((h) => h.name === name && h.mode === "exclusive")) this.state.value = "elsewhere";
    void locks.request(name, {}, () => {
      if (!got()) return;
      return new Promise<void>((resolve) => (this.release = resolve));
    });
  }

  private hear(m: Message): void {
    if (m.t === "who") return this.state.peek() === "open" ? this.tell() : undefined;
    if (!("key" in m) || m.key !== this.key || nameOf(m.what) !== nameOf(this.what)) return;
    if (m.t === "close") this.env.close();
    else if (m.t === "raise") {
      this.env.focus();
      if (this.env.hasFocus()) this.bus.post({ t: "front", key: this.key, what: this.what });
    }
  }
}
