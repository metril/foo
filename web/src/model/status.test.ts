// @vitest-environment happy-dom
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { effect, signal } from "@preact/signals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent_State, PaneInfoSchema, SessionSchema } from "../gen/foo_pb.ts";
import { age, Ages, folder, paneView, sessionName, sessionView, steady, tabView } from "./status.ts";

type Init = MessageInitShape<typeof PaneInfoSchema>;
const pane = (init: Init = {}) => create(PaneInfoSchema, { pane: 1, name: "shell", cwd: "/home/ann/api", ...init });
const status = (s: object, init: Init = {}) => pane({ ...init, status: s } as Init);

const SEEN = 100_000;
/** What was looked at: whatever differs from it is news, earlier or later. */
const LOOK = { attention: SEEN, agent: SEEN, ended: SEEN, command: 0 };
const agent = (state: Agent_State, atMs: number, text = "") => ({ state, atMs: BigInt(atMs), text });
const open = { startedMs: 5_000n };
const ended = (endedMs: number, ran: number, exit = 0) => ({ startedMs: BigInt(endedMs - ran), endedMs: BigInt(endedMs), exit });
const bell = (atMs: number, text = "") => ({ atMs: BigInt(atMs), text });

describe("paneView", () => {
  const { WAITING, WORKING, DONE } = Agent_State;
  it.each<[string, Init, string, string, number?, string?]>([
    ["nothing known", {}, "idle", ""],
    ["a password", { asksSecret: true }, "needs", "asks"],
    ["a password and a bell: no time", { asksSecret: true, status: { attention: bell(SEEN + 1, "t") } }, "needs", "asks"],
    ["a bell earlier than the one looked at", { status: { attention: bell(SEEN - 1) } }, "needs", "asks", SEEN - 1],
    ["another command ended at the same time", { status: { command: { ...ended(SEEN, 10_100), number: 2 } } }, "done", "finished", SEEN],
    ["an agent waiting", { status: { agent: agent(WAITING, SEEN + 1, "ok?") } }, "needs", "asks", SEEN + 1, "ok?"],
    ["an agent waiting, looked at", { status: { program: "claude", command: open, agent: agent(WAITING, SEEN) } }, "idle", ""],
    ["a notification", { status: { attention: bell(SEEN + 1, "a: b") } }, "needs", "asks", SEEN + 1, "a: b"],
    ["a bell", { status: { attention: bell(SEEN + 1) } }, "needs", "asks", SEEN + 1],
    ["a bell, looked at", { status: { attention: bell(SEEN) } }, "idle", ""],
    ["a notification's text for an agent with none", { status: { agent: agent(WAITING, SEEN + 2), attention: bell(SEEN + 1, "t") } }, "needs", "asks", SEEN + 2, "t"],
    ["an agent working", { status: { program: "claude", agent: agent(WORKING, 7, "tests") } }, "working", "running", 7, "tests"],
    ["a command", { status: { program: "cargo", command: open } }, "working", "running", 5_000],
    ["a script", { status: { program: "python3", command: open } }, "working", "running", 5_000],
    ["a long script ended", { status: { program: "bash", command: ended(SEEN + 1, 10_100) } }, "done", "finished", SEEN + 1],
    ["a full-screen program", { status: { program: "cargo", command: open, fullScreen: true } }, "idle", ""],
    ["an interactive program", { status: { program: "psql", command: open } }, "idle", ""],
    ["an agent that does not report", { status: { program: "claude", command: open } }, "idle", ""],
    ["an agent done", { status: { agent: agent(DONE, SEEN + 1, "all good") } }, "done", "finished", SEEN + 1, "all good"],
    ["an agent done, looked at", { status: { agent: agent(DONE, SEEN) } }, "idle", ""],
    ["a long command ended", { status: { command: ended(SEEN + 1, 10_100) } }, "done", "finished", SEEN + 1],
    ["a long command failed", { status: { command: ended(SEEN + 1, 10_100, 1) } }, "done", "failed (1)", SEEN + 1],
    ["a command of 10.0 s", { status: { command: ended(SEEN + 1, 10_000) } }, "idle", ""],
    ["a long command, looked at", { status: { command: ended(SEEN, 10_100) } }, "idle", ""],
    ["needs before working", { status: { agent: agent(WORKING, 1), attention: bell(SEEN + 1) } }, "needs", "asks", SEEN + 1],
    ["an agent done, its command open", { status: { program: "node", command: open, agent: agent(DONE, SEEN + 1) } }, "done", "finished", SEEN + 1],
    ["an agent waiting and looked at, its command open", { status: { program: "node", command: open, agent: agent(WAITING, SEEN) } }, "idle", ""],
  ])("%s", (_, init, state, words, since, text) => {
    const view = paneView(pane(init), LOOK, "/home/ann");
    expect([view.state, view.words, view.since, view.text]).toEqual([state, words, since, text]);
  });

  it("names a pane", () => {
    const name = (s: object, title = "") => paneView(status(s, { title }), undefined, "/home/ann").name;
    expect(name({ agentName: "review", titleByProgram: true, program: "claude" }, "t")).toBe("review");
    expect(name({ titleByProgram: true, program: "make" }, "building")).toBe("building");
    expect(name({ program: "claude" }, "fixing")).toBe("fixing");
    // The shell's prompt set it before the agent ran.
    expect(name({ program: "claude" }, "ann@atlas: ~")).toBe("claude");
    expect(name({ program: "zsh" }, "~/api")).toBe("zsh");
    expect(name({}, "")).toBe("shell");
  });

  it("shows and judges a program by one name", () => {
    const view = (program: string, title = "") => paneView(status({ program, command: open }, { title }), undefined, "/home/ann");
    expect(view("node-MainThread")).toMatchObject({ program: "node", name: "node", icon: "script" });
    expect(view("claude-MainThread", "fixing")).toMatchObject({ program: "claude", name: "fixing", state: "idle" });
    expect(view("Vim")).toMatchObject({ program: "Vim", name: "Vim", state: "idle", icon: "editor" });
  });

  it("says the program, folder and icon", () => {
    const view = paneView(status({ program: "vim" }, { title: "claude" }), undefined, "/home/ann");
    expect([view.program, view.folder, view.icon]).toEqual(["vim", "~/api", "editor"]);
  });

  it("is as in step 1 without a status", () => {
    const view = paneView(pane({ title: "notes.md - VIM" }), undefined, "/home/ann");
    expect([view.name, view.program, view.icon, view.state]).toEqual(["notes.md - VIM", "", "editor", "idle"]);
  });
});

describe("sessionView", () => {
  const leaf = (id: number) => ({ kind: { case: "pane" as const, value: id } });
  const session = (name = "") =>
    create(SessionSchema, {
      session: 1,
      name,
      tabs: [
        { tab: 1, root: { kind: { case: "split", value: { split: 9, children: [leaf(1), leaf(2)] } } } },
        { tab: 2, root: leaf(3) },
      ],
    });
  const panes = (...list: Init[]) => {
    const map = new Map(list.map((p) => [p.pane!, pane(p)]));
    return (id: number) => map.get(id);
  };
  const program = (id: number, program: string, more = {}): Init => ({ pane: id, status: { program, ...more } });
  const never = () => undefined;

  it("shows the most urgent pane, in the session's words", () => {
    const map = panes(program(1, "vim"), program(2, "cargo", { command: open }), program(3, "zsh", { attention: bell(1) }));
    expect(sessionView(session(), map, never, "/home/ann")).toMatchObject({ pane: 3, state: "needs", words: "needs you", name: "zsh" });
    expect(sessionView(session(), map, () => ({ attention: 1 }), "/home/ann")).toMatchObject({ pane: 2, words: "working" });
  });

  it("else the focused one, else the first", () => {
    const map = panes(program(1, "vim"), program(2, "zsh"), program(3, "less"));
    expect(sessionView(session("api"), map, never, "/home/ann")).toMatchObject({ pane: 1, words: "", name: "api" });
    expect(sessionView(session(), map, never, "/home/ann", 3)).toMatchObject({ pane: 3, name: "less" });
  });

  it("puts a password prompt above what else needs a person", () => {
    const map = new Map([pane(program(1, "zsh", { attention: bell(1) })), pane({ pane: 2, asksSecret: true }), pane({ pane: 3, asksSecret: true })].map((p) => [p.pane, p]));
    const shown = (focused?: number) => sessionView(session(), (id) => map.get(id), never, "/home/ann", focused)!.pane;
    expect([shown(), shown(1), shown(3)]).toEqual([2, 2, 3]);
  });

  it("shows a tab by its typed name, else its pane's", () => {
    const map = panes(program(1, "vim"), program(2, "cargo", { command: open }), program(3, "zsh"));
    const [split, single] = session().tabs;
    expect(tabView(split!, map, never, "/home/ann")).toMatchObject({ pane: 2, words: "working", name: "cargo" });
    expect(tabView({ ...single!, name: "logs" }, map, never, "/home/ann")).toMatchObject({ pane: 3, words: "", name: "logs" });
    expect(tabView(single!, panes(), never, "/home/ann")).toBeUndefined();
  });

  it("skips panes it does not know, and shows nothing of none", () => {
    expect(sessionView(session(), panes(program(3, "less")), never, "/home/ann")!.pane).toBe(3);
    expect(sessionView(session("api"), panes(), never, "/home/ann")).toBeUndefined();
  });
});

it("keeps the old view while its fields are the same", () => {
  const from = signal({ a: 1, b: "x" });
  const view = steady(() => ({ ...from.value }));
  const first = view.value;
  from.value = { a: 1, b: "x" };
  expect(view.value).toBe(first);
  from.value = { a: 2, b: "x" };
  expect(view.value).toEqual({ a: 2, b: "x" });
  expect(steady(() => undefined).value).toBeUndefined();
});

it("names a session of step 1 by its given name, else its program's title", () => {
  const name = (name: string, title: string) => sessionName(pane({ name, title }));
  expect(name("build", "vim")).toBe("build");
  expect(name("shell", "notes.md - VIM")).toBe("notes.md - VIM");
  expect(name("shell", "ann@atlas: ~/api")).toBe("shell");
  expect(name("shell", "")).toBe("shell");
});

it("shortens the home the host told of, and no other", () => {
  expect(folder("/srv/people/ann", "/srv/people/ann")).toBe("~");
  expect(folder("/srv/people/ann/api", "/srv/people/ann/")).toBe("~/api");
  expect(folder("/srv/people/anna", "/srv/people/ann")).toBe("/srv/people/anna");
  // A server that says none, and one whose home is the root.
  expect(folder("/home/ann/api", "")).toBe("/home/ann/api");
  expect(folder("/srv", "/")).toBe("/srv");
});

it("says how long ago", () => {
  const h = 3_600_000;
  expect([-5, 0, 59_999, 60_000, h - 1, h, 24 * h - 1, 24 * h, 120 * h].map(age)).toEqual(
    ["now", "now", "now", "1m", "59m", "1h", "23h", "1d", "5d"],
  );
});

describe("Ages", () => {
  let hidden = false;
  beforeEach(() => {
    hidden = false;
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const show = (visible: boolean) => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("redraws on waking, and waits no longer than a timer can", () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const ages = new Ages(() => Date.now());
    const now = Date.now();
    const drawn: string[] = [];
    const stops = [effect(() => void drawn.push(ages.of(now - 2 * 3_600_000)))];
    // Asleep: the clock goes on and the timer does not.
    vi.setSystemTime(now + 5 * 3_600_000);
    dispatchEvent(new Event("focus"));
    expect(drawn).toEqual(["2h", "7h"]);
    dispatchEvent(new Event("focus"));
    expect(drawn).toHaveLength(2);
    // Or something else is drawn first.
    vi.setSystemTime(now + 10 * 3_600_000);
    stops.push(effect(() => void ages.of(now)));
    vi.advanceTimersByTime(0);
    expect(drawn.at(-1)).toBe("12h");
    stops.forEach((stop) => stop());

    const far = new Ages(() => 0);
    stops[0] = effect(() => void far.of(100 * 86_400_000));
    expect(Math.max(...set.mock.calls.map((call) => call[1]!))).toBeLessThanOrEqual(86_400_000);
    stops[0]();
  });

  it("redraws with one timer, set for the next change, while shown and read", () => {
    const ages = new Ages(() => Date.now());
    const now = Date.now();
    expect(vi.getTimerCount()).toBe(0);
    const drawn: string[] = [];
    const stop = effect(() => void drawn.push(`${ages.of(now - 30_000)} ${ages.of(now - 3_500_000)}`));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(drawn).toEqual(["now 58m"]);
    vi.advanceTimersByTime(1);
    expect(drawn.at(-1)).toBe("1m 58m");
    show(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3_600_000);
    show(true);
    expect(drawn.at(-1)).toBe("1h 1h");
    expect(vi.getTimerCount()).toBe(1);
    stop();
    vi.runOnlyPendingTimers();
    expect(vi.getTimerCount()).toBe(0);
  });
});
