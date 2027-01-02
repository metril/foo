// When each pane was last looked at, in the host's time. Saved under the host's
// key, and shared between the windows of this browser by its storage event.
import { effect, type ReadonlySignal, signal } from "@preact/signals";
import type { PaneInfo } from "../gen/foo_pb.ts";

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
  private readonly times = signal<Times>(new Map());

  constructor(
    private readonly key: ReadonlySignal<string>,
    private readonly panes: ReadonlySignal<ReadonlyMap<number, PaneInfo>>,
  ) {
    effect(() => {
      const now = key.value;
      this.times.value = now ? read(now) : new Map();
      if (now) forgetOthers(now);
    });
    addEventListener("storage", (event) => {
      const now = key.peek();
      if (now && event.key === PREFIX + now) this.times.value = merged(this.times.peek(), read(now));
    });
  }

  at(pane: number): number {
    return this.times.value.get(pane) ?? 0;
  }

  look(pane: number, ms: number): void {
    if (ms <= (this.times.peek().get(pane) ?? 0)) return;
    const key = this.key.peek();
    const known = this.panes.peek();
    let times = merged(key ? read(key) : new Map(), this.times.peek()).set(pane, ms);
    // Before the panes are listed, none is known to be gone.
    if (known.size) times = new Map([...times].filter(([id]) => id === pane || known.has(id)));
    if (times.size > MOST) times = new Map([...times].sort((a, b) => b[1] - a[1]).slice(0, MOST));
    this.times.value = times;
    if (!key) return;
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(Object.fromEntries(times)));
    } catch {
      // Only remembering it is lost.
    }
  }
}
