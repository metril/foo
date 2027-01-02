// @vitest-environment happy-dom
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { effect, signal } from "@preact/signals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent_State, PaneInfoSchema, SessionSchema } from "../gen/foo_pb.ts";
import { age, Ages, folder, paneView, sessionName, sessionView, steady } from "./status.ts";

type Init = MessageInitShape<typeof PaneInfoSchema>;
const pane = (init: Init = {}) => create(PaneInfoSchema, { pane: 1, name: "shell", cwd: "/home/ann/api", ...init });
const status = (s: object, init: Init = {}) => pane({ ...init, status: s } as Init);

const SEEN = 100_000;
const agent = (state: Agent_State, atMs: number, text = "") => ({ state, atMs: BigInt(atMs), text });
const open = { startedMs: 5_000n };
const ended = (endedMs: number, ran: number, exit = 0) => ({ startedMs: BigInt(endedMs - ran), endedMs: BigInt(endedMs), exit });
const bell = (atMs: number, text = "") => ({ atMs: BigInt(atMs), text });

describe("paneView", () => {
  const { WAITING, WORKING, DONE } = Agent_State;
  it.each<[string, Init, string, string, number?, string?]>([
    ["nothing known", {}, "idle", ""],
    ["a password", { asksSecret: true }, "needs", "asks"],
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
    const view = paneView(pane(init), SEEN, "ann");
    expect([view.state, view.words, view.since, view.text]).toEqual([state, words, since, text]);
  });

  it("names a pane", () => {
    const name = (s: object, title = "") => paneView(status(s, { title }), 0, "ann").name;
    expect(name({ agentName: "review", titleByProgram: true, program: "claude" }, "t")).toBe("review");
    expect(name({ titleByProgram: true, program: "make" }, "building")).toBe("building");
    expect(name({ program: "claude" }, "fixing")).toBe("fixing");
    // The shell's prompt set it before the agent ran.
    expect(name({ program: "claude" }, "ann@atlas: ~")).toBe("claude");
    expect(name({ program: "zsh" }, "~/api")).toBe("zsh");
    expect(name({}, "")).toBe("shell");
  });

  it("says the program, folder and icon", () => {
    const view = paneView(status({ program: "vim" }, { title: "claude" }), 0, "ann");
    expect([view.program, view.folder, view.icon]).toEqual(["vim", "~/api", "editor"]);
  });

  it("is as in step 1 without a status", () => {
    const view = paneView(pane({ title: "notes.md - VIM" }), 0, "ann");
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
  const never = () => 0;

  it("shows the most urgent pane, in the session's words", () => {
    const map = panes(program(1, "vim"), program(2, "cargo", { command: open }), program(3, "zsh", { attention: bell(1) }));
    expect(sessionView(session(), map, never, "ann")).toMatchObject({ pane: 3, state: "needs", words: "needs you", name: "zsh" });
    expect(sessionView(session(), map, () => 1, "ann")).toMatchObject({ pane: 2, words: "working" });
  });

  it("else the focused one, else the first", () => {
    const map = panes(program(1, "vim"), program(2, "zsh"), program(3, "less"));
    expect(sessionView(session("api"), map, never, "ann")).toMatchObject({ pane: 1, words: "", name: "api" });
    expect(sessionView(session(), map, never, "ann", 3)).toMatchObject({ pane: 3, name: "less" });
  });

  it("skips panes it does not know, and shows nothing of none", () => {
    expect(sessionView(session(), panes(program(3, "less")), never, "ann")!.pane).toBe(3);
    expect(sessionView(session("api"), panes(), never, "ann")).toBeUndefined();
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

it("shortens the user's own home", () => {
  expect(folder("/home/ann", "ann")).toBe("~");
  expect(folder("/home/ann/api", "ann")).toBe("~/api");
  expect(folder("/Users/ann/x", "ann")).toBe("~/x");
  expect(folder("/root/x", "root")).toBe("~/x");
  expect(folder("/home/anna", "ann")).toBe("/home/anna");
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
