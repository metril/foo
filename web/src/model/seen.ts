// When each pane was last looked at, in the host's time. Saved under the host's
// key, and shared between the windows of this browser by its storage event.
import { batch, effect, type ReadonlySignal, type Signal, signal, untracked } from "@preact/signals";
import type { HostModel } from "./host.ts";

const PREFIX = "foo.seen.";
/** As many as a host has panes. */
const MOST = 256;

type Times = ReadonlyMap<number, number>;

function read(key: string): Times {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFIX + key) ?? "{}") as Record<string, unknown>;
    return new Map(Object.entries(saved ?? {}).flatMap(([pane, ms]) => (typeof ms === "number" ? [[Number(pane), ms]] : [])));
  } catch {
    // Spoilt, or storage refuses.
    return new Map();
  }
}

/** The later of the two times of each pane. */
function merged(a: Times, b: Times): Map<number, number> {
  const all = new Map(a);
  for (const [pane, ms] of b) all.set(pane, Math.max(ms, all.get(pane) ?? 0));
  return all;
}

/** What was saved of this host's other instances is of no more use. */
function forgetOthers(key: string): void {
  const host = PREFIX + key.slice(0, key.lastIndexOf(".") + 1);
  try {
    for (const name of Object.keys(localStorage)) {
      if (name.startsWith(host) && name !== PREFIX + key) localStorage.removeItem(name);
    }
  } catch {
    // Then it stays.
  }
}

export class Seen {
  private times: Times = new Map();
  /** One for each pane asked about, so that a look redraws no other. */
  private readonly each = new Map<number, Signal<number>>();
  private loaded = "";

  private readonly key: HostModel["key"];
  private readonly panes: HostModel["panes"];

  constructor({ key, panes, listedAt }: Pick<HostModel, "key" | "panes" | "listedAt">) {
    this.key = key;
    this.panes = panes;
    effect(() => {
      const now = key.value;
      const limit = listedAt.value?.now;
      untracked(() => this.load(now, limit));
    });
    addEventListener("storage", (event) => {
      const now = key.peek();
      if (now && event.key === PREFIX + now) this.set(merged(this.times, read(now)));
    });
  }

  /** What is saved and held for `key`, with no look later than `limit`. */
  private load(key: string, limit = Infinity): void {
    let times: Times = new Map();
    if (key) {
      times = key === this.loaded ? merged(read(key), this.times) : read(key);
      if (key !== this.loaded) forgetOthers(key);
    }
    this.loaded = key;
    const late = [...times.values()].some((ms) => ms > limit);
    if (late) times = new Map([...times].map(([pane, ms]) => [pane, Math.min(ms, limit)]));
    this.set(times);
    if (late) this.save(times);
  }

  at(pane: number): number {
    return this.one(pane).value;
  }

  private one(pane: number): ReadonlySignal<number> {
    let one = this.each.get(pane);
    if (!one) this.each.set(pane, (one = signal(this.times.get(pane) ?? 0)));
    return one;
  }

  private set(times: Times): void {
    this.times = times;
    batch(() => {
      for (const [pane, one] of this.each) one.value = times.get(pane) ?? 0;
    });
  }

  look(pane: number, ms: number): void {
    if (ms <= (this.times.get(pane) ?? 0)) return;
    const key = this.key.peek();
    const known = this.panes.peek();
    let times = merged(key ? read(key) : new Map(), this.times).set(pane, ms);
    // Before the panes are listed, none is known to be gone.
    if (known.size) times = new Map([...times].filter(([id]) => id === pane || known.has(id)));
    if (times.size > MOST) times = new Map([...times].sort((a, b) => b[1] - a[1]).slice(0, MOST));
    this.set(times);
    this.save(times);
  }

  private save(times: Times): void {
    const key = this.key.peek();
    if (!key) return;
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(Object.fromEntries(times)));
    } catch {
      // Only remembering it is lost.
    }
  }
}
