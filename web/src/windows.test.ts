import { type Signal, signal } from "@preact/signals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bus, type Env, type Out, outOf, Own, type Popup, Windows } from "./windows.ts";

interface Page {
  session: Map<string, string>;
  name: string;
  closed: boolean;
  focused: boolean;
  env: Env;
  bus: Bus;
  gone(): void;
}

/** The channel, the locks and the windows of one browser. */
function browser() {
  const ends: { onmessage: ((e: { data: unknown }) => void) | null; closed?: boolean }[] = [];
  const held = new Map<string, { exclusive: boolean; waiting: { shared: boolean; run(): void }[] }>();
  const popups: (Omit<Popup, "closed"> & { closed: boolean; name: string; url: string })[] = [];
  const state = { block: false, locks: true };

  const channel = () => {
    const end: (typeof ends)[number] & { postMessage(data: unknown): void } = {
      onmessage: null,
      postMessage(data: unknown) {
        if (end.closed) return;
        for (const other of ends) if (other !== end && !other.closed) queueMicrotask(() => other.onmessage?.({ data: structuredClone(data) }));
      },
    };
    ends.push(end);
    return end;
  };

  /** What a page holds goes with it. */
  function locks() {
    const mine: (() => void)[] = [];
    /** Nothing is granted to a page that has gone. */
    let dead = false;
    const api = {
      request(name: string, options: { mode?: "shared" | "exclusive"; ifAvailable?: boolean }, run: (lock: unknown) => unknown) {
        const lock = held.get(name) ?? { exclusive: false, waiting: [] };
        held.set(name, lock);
        const shared = options.mode === "shared";
        const go = () => {
          if (dead) return;
          let free = () => {};
          if (!shared) {
            lock.exclusive = true;
            let freed = false;
            free = () => {
              if (freed) return;
              freed = true;
              lock.exclusive = false;
              for (const next of lock.waiting.splice(0)) next.run();
            };
            mine.push(free);
          }
          // Held until what the callback gives is done, or the page goes.
          queueMicrotask(() => void (dead || Promise.resolve(run({ name })).then(free)));
        };
        if (lock.exclusive && options.ifAvailable) queueMicrotask(() => run(null));
        else if (lock.exclusive) lock.waiting.push({ shared, run: go });
        else go();
        return Promise.resolve();
      },
      query: async () => ({ held: [...held].filter(([, l]) => l.exclusive).map(([name]) => ({ name, mode: "exclusive" })) }),
    };
    return { api, release: () => ((dead = true), mine.splice(0).forEach((free) => free())) };
  }

  let ids = 0;
  function page(session = new Map<string, string>(), name = ""): Page {
    const end = channel();
    const lock = locks();
    const self: Page = {
      session,
      name,
      closed: false,
      focused: true,
      env: {
        locks: state.locks ? (lock.api as never) : undefined,
        storage: {
          getItem: (k: string) => session.get(k) ?? null,
          setItem: (k: string, v: string) => void (self.closed || session.set(k, v)),
          removeItem: (k: string) => void session.delete(k),
        },
        open: (url: string, name: string) => {
          if (state.block) return null;
          const held = popups.find((p) => p.name === name && !p.closed);
          if (held) return held;
          const popup = { name, url, closed: false, location: { href: url || "about:blank" }, focus: vi.fn(), close: vi.fn(() => void (popup.closed = true)) };
          popups.push(popup);
          return popup;
        },
        hasFocus: () => self.focused,
        newId: () => `w${++ids}`,
        self: (anew?: boolean) => {
          if (anew || !self.name) self.name = `foo-w${++ids}`;
          return self.name.slice(4);
        },
        close: () => {
          for (const popup of popups) if (popup.name === self.name) popup.closed = true;
          self.gone();
        },
        focus: vi.fn(),
        box: () => ({ x: 5, y: 6, w: 700, h: 400 }),
      },
      bus: new Bus(end),
      /** As a closed or a crashed window: nothing more is said. */
      gone() {
        self.closed = true;
        end.closed = true;
        lock.release();
      },
    };
    return self;
  }
  return { page, popups, state };
}

const KEY = "h.1";
/** The host's panes, and the tab of each. */
const panes = signal(new Map<number, number>());
const change = (edit: (now: Map<number, number>) => void) => {
  const next = new Map(panes.value);
  edit(next);
  panes.value = next;
};
const model = (scope: Signal<string>) => ({
  scope,
  has: (what: Out) => ("pane" in what ? panes.value.has(what.pane) : [...panes.value.values()].includes(what.tab)),
  ofTab: (tab: number) => [...panes.value].filter(([, t]) => t === tab).map(([p]) => p),
  tabOf: (pane: number) => panes.value.get(pane),
});

function main(world: ReturnType<typeof browser>, session?: Map<string, string>) {
  const at = world.page(session);
  const scope = signal(KEY);
  const windows = new Windows(at.env, at.bus, model(scope));
  return { ...at, at, windows, scope, hidden: () => [...windows.hidden.value].filter((p) => panes.value.has(p)).sort((a, b) => a - b) };
}

/** A window of its own: the last one opened for `what`, or one opened by hand. */
function child(world: ReturnType<typeof browser>, what: Out, session?: Map<string, string>, name?: string) {
  const asked = "pane" in what ? `#pane=${what.pane}` : `#tab=${what.tab}`;
  const at = world.page(session, name ?? world.popups.findLast((p) => p.url.endsWith(asked))?.name ?? "");
  const own = new Own(what, at.env, at.bus);
  own.listed(KEY);
  /** What it draws, having heard the host. */
  const shows = () => {
    if (!at.closed) own.settle(panes.value, 0);
    return at.closed || own.state.value !== "open" ? [] : [...panes.value].filter(([p, tab]) => own.shows(p, tab)).map(([p]) => p);
  };
  return { at, own, what, shows };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  panes.value = new Map([[1, 10], [2, 10], [3, 30]]);
});
afterEach(() => void vi.useRealTimers());

it("reads which pane or tab a page is for", () => {
  expect(outOf("#pane=3")).toEqual({ pane: 3 });
  expect(outOf("#tab=12&code=abc")).toEqual({ tab: 12 });
  for (const hash of ["", "#code=abc", "#pane=0", "#pane=x", "#pane=-1", "#pane=1.5"]) expect(outOf(hash)).toBeUndefined();
});

it("opens a window for a pane, and docks it once the window has gone", async () => {
  const world = browser();
  const a = main(world);
  expect(a.windows.undock({ pane: 1 })).toBe(true);
  expect(a.hidden()).toEqual([1]);
  expect(a.windows.out.value).toEqual([{ pane: 1 }]);
  expect(world.popups.map((p) => p.url)).toEqual([expect.stringMatching(/#pane=1$/)]);
  const c = child(world, { pane: 1 });
  await settle();
  world.popups[0]!.closed = true;
  c.at.gone();
  await settle();
  expect(a.hidden()).toEqual([]);
});

it("moves nothing when the browser blocks the window", () => {
  const world = browser();
  const a = main(world);
  world.state.block = true;
  expect(a.windows.undock({ pane: 1 })).toBe(false);
  expect(a.hidden()).toEqual([]);
});

it("keeps a pane out while its window reloads", async () => {
  const world = browser();
  const a = main(world);
  a.windows.undock({ pane: 1 });
  const c = child(world, { pane: 1 });
  await settle();
  c.at.gone();
  await wait(500);
  expect(a.hidden()).toEqual([1]);
  child(world, { pane: 1 }, c.at.session, c.at.name);
  await wait(5000);
  expect(a.hidden()).toEqual([1]);
});

it("hides in a second page what is open elsewhere, and docks in both", async () => {
  const world = browser();
  const a = main(world);
  a.windows.undock({ pane: 1 });
  const c = child(world, { pane: 1 });
  await settle();
  const b = main(world);
  await settle();
  expect([a.hidden(), b.hidden()]).toEqual([[1], [1]]);
  c.own.dock();
  await settle();
  expect([a.hidden(), b.hidden(), c.at.closed]).toEqual([[], [], true]);
});

it("keeps open windows out after a reload, and offers to reopen the rest", async () => {
  const world = browser();
  const a = main(world);
  a.windows.undock({ pane: 1 });
  a.windows.undock({ pane: 3 });
  child(world, { pane: 1 });
  const other = child(world, { pane: 3 });
  await settle();
  // The page goes, then one window, then the page is back.
  a.gone();
  other.at.gone();
  world.popups[1]!.closed = true;
  const again = main(world, a.session);
  expect(again.hidden()).toEqual([1, 3]);
  await settle();
  expect(again.hidden()).toEqual([1]);
  expect(again.windows.closed.value).toEqual([{ pane: 3 }]);
  again.windows.reopen();
  expect([again.hidden(), again.windows.closed.value]).toEqual([[1, 3], []]);
  const third = main(world, new Map(again.session));
  third.windows.dismiss();
  expect(third.windows.closed.value).toEqual([]);
});

it("asks over the channel where there are no locks", async () => {
  const world = browser();
  world.state.locks = false;
  const a = main(world);
  a.windows.undock({ pane: 1 });
  const c = child(world, { pane: 1 });
  await settle();
  // A crash says nothing: only a question finds it.
  c.at.gone();
  await wait(60_000);
  expect(a.hidden()).toEqual([1]);
  a.windows.raise({ pane: 1 });
  await wait(1000);
  expect(a.hidden()).toEqual([]);
});

it("docks what a reload no longer finds, where there are no locks", async () => {
  const world = browser();
  world.state.locks = false;
  const a = main(world);
  a.windows.undock({ pane: 1 });
  const again = main(world, new Map(a.session));
  expect(again.hidden()).toEqual([1]);
  await wait(1000);
  expect([again.hidden(), again.windows.closed.value]).toEqual([[], [{ pane: 1 }]]);
});

it("hides what a window splits off, from before the host tells of it", async () => {
  const world = browser();
  const a = main(world);
  a.windows.undock({ pane: 3 });
  const c = child(world, { pane: 3 });
  await settle();
  c.own.splitting();
  await settle();
  // Nothing but the host's own telling draws the page again.
  change((now) => now.set(4, 30));
  expect(a.hidden()).toEqual([3, 4]);
  c.own.add(4);
  await settle();
  expect(a.hidden()).toEqual([3, 4]);
});

it("raises a window, and says when the browser would not", async () => {
  const world = browser();
  const a = main(world);
  const refused = vi.fn();
  a.windows.refused = refused;
  a.windows.undock({ pane: 1 });
  const c = child(world, { pane: 1 });
  await settle();
  c.at.focused = false;
  expect(a.windows.raise({ pane: 1 })).toBe(true);
  expect(world.popups[0]!.focus).toHaveBeenCalled();
  await wait(1000);
  expect(refused).toHaveBeenCalledOnce();
  c.at.focused = true;
  a.windows.raise({ pane: 1 });
  await wait(1000);
  expect(refused).toHaveBeenCalledOnce();
});

it("takes no message of another shape, and says nothing secret", async () => {
  const world = browser();
  const a = main(world);
  const other = world.page();
  for (const message of [null, 1, { t: "here" }, { t: "here", key: KEY, what: { pane: "1" }, panes: [1] }, { t: "here", key: KEY, what: { pane: 1 }, panes: "1" }]) {
    other.bus.post(message as never);
  }
  await settle();
  expect(a.hidden()).toEqual([]);
});

it("says in a second window of a pane that it is open in another", async () => {
  const world = browser();
  const first = child(world, { pane: 1 });
  await settle();
  const second = child(world, { pane: 1 });
  await settle();
  expect([first.own.state.value, second.own.state.value]).toEqual(["open", "elsewhere"]);
  first.at.gone();
  await settle();
  expect(second.own.state.value).toBe("open");
});

it("is gone once the host numbers its panes anew", async () => {
  const world = browser();
  const first = child(world, { pane: 1 });
  await settle();
  first.own.listed("h.2");
  expect(first.own.state.value).toBe("gone");
});

it("stays gone if the pane was never there", async () => {
  const world = browser();
  const a = main(world);
  const c = child(world, { pane: 9 });
  c.own.end();
  await settle();
  expect([c.own.state.value, a.hidden()]).toEqual(["gone", []]);
});

it("lets a second page have a pane whose window went before it had said anything", async () => {
  const world = browser();
  const a = main(world);
  const b = main(world);
  a.windows.undock({ pane: 1 });
  await settle();
  expect(b.hidden()).toEqual([1]);
  a.windows.dock({ pane: 1 });
  await settle();
  expect([a.hidden(), b.hidden()]).toEqual([[], []]);
  // Closed before it loaded: the page that opened it finds that, and tells.
  a.windows.undock({ pane: 1 });
  await settle();
  world.popups.at(-1)!.closed = true;
  a.windows.focused();
  await settle();
  expect([a.hidden(), b.hidden()]).toEqual([[], []]);
  // With the opening page gone too, the other looks once for itself.
  a.windows.undock({ pane: 1 });
  await settle();
  a.at.gone();
  await wait(20_000);
  expect(b.hidden()).toEqual([]);
});

it("opens another window for a pane that has left its first", async () => {
  const world = browser();
  const a = main(world);
  a.windows.undock({ pane: 2 });
  const c = child(world, { pane: 2 });
  await settle();
  change((now) => now.set(5, 10));
  c.own.add(5);
  await settle();
  // Another client moves the first pane to a tab of its own.
  change((now) => now.set(2, 20));
  c.own.settle(panes.value, 5);
  await settle();
  expect(a.hidden()).toEqual([5]);
  expect(a.windows.undock({ pane: 2 })).toBe(true);
  const again = child(world, { pane: 2 });
  await settle();
  expect(world.popups).toHaveLength(2);
  expect([again.shows(), c.shows(), a.hidden()]).toEqual([[2], [5], [2, 5]]);
});
