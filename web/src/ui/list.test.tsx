// @vitest-environment happy-dom
// The list of sessions: folding, the keyboard, names, order, and the bar.
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, ui } from "../commands.ts";
import { Attached_Mode, ListReplySchema, type PaneInfo } from "../gen/foo_pb.ts";
import type { Link, LinkState } from "../link/link.ts";
import { peek, setPrefs } from "../list.ts";
import type { FooClient } from "../wire/client.ts";
import { connection, FakeView } from "../testing.ts";
import { Workspace } from "../workspace.ts";
import { App } from "./App.tsx";

const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
const across = (ids: number[]) =>
  ids.length === 1 ? leaf(ids[0]!) : { weight: 1, kind: { case: "split" as const, value: { split: 900 + ids[0]!, children: ids.map(leaf) } } };
const info = (pane: number, program = "bash") => ({ pane, name: "shell", cwd: "/home/ann/api", title: "", status: { program } }) as unknown as PaneInfo;
/** Each session is its tabs, each tab its panes; it takes its first pane's number. */
type Sessions = number[][][];
const sessionsOf = (sessions: Sessions, names: Record<number, string> = {}) =>
  sessions.map((tabs) => ({ session: tabs[0]![0]!, name: names[tabs[0]![0]!] ?? "", tabs: tabs.map((p) => ({ tab: p[0]!, root: across(p) })) }));

let stops: (() => void)[] = [];

function page(sessions: Sessions, { names = {}, version = 3, home = "/home/ann" }: { names?: Record<number, string>; version?: number; home?: string } = {}) {
  const workspace = new Workspace();
  const server = connection(workspace.events);
  server.client.version = version;
  server.client.home = home;
  const link = {
    client: signal<FooClient | undefined>(server.client),
    state: signal<LinkState>("online"),
    serverUp: signal(true),
    host: signal({ name: "atlas", user: "ann" }),
    error: signal(""),
    typing: signal(false),
    outdated: signal(false),
    hostId: "h",
    startServer: () => {},
    logout: () => {},
  };
  stops.push(workspace.follow(link));
  const list = { panes: sessions.flat(2).map((id) => info(id)), sessions: sessionsOf(sessions, names), nowMs: 0n };
  act(() => workspace.events.list!(create(ListReplySchema, list)));
  /** Each terminal's view, and how it says that its size may have changed. */
  const views: { view: FakeView; resize(): void }[] = [];
  const terminals = {
    createView: (_: HTMLElement, on: { resize(): void }) => {
      const view = new FakeView();
      views.push({ view, resize: on.resize });
      return view;
    },
    loadFont: () => Promise.resolve(),
  };
  act(() => render(<App link={link as unknown as Link} workspace={workspace} terminals={terminals} />, document.body));
  const event = (pane: number, kind: object) => act(() => server.say({ case: "event", value: { pane, kind: kind as never } }));
  const rang = (pane: number) =>
    event(pane, { case: "status", value: { program: "bash", attention: { atMs: 1n } } });
  return { workspace, server, link, event, rang, views };
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const items = () => [...document.querySelectorAll<HTMLElement>(".sidebar [role=treeitem]")];
const names = () => items().map((item) => item.querySelector(".name, h1")!.textContent);
const row = (key: string) => $(`.sidebar [data-key="${key}"]`);
const at = () => (document.activeElement as HTMLElement).dataset.key;
const tabStops = () => items().filter((item) => item.tabIndex === 0).map((item) => item.dataset.key);
const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
const click = (el: Element) => act(() => void (el as HTMLElement).click());
/** A click as a mouse makes it: `detail` counts the presses of a double-click. */
const mouse = (el: Element, type: string, detail: number) =>
  act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })));
const focus = (key: string) => act(() => row(key).focus());
const settle = () => act(async () => void (await Promise.resolve()));
const nine: Sessions = [[[1]], [[2]], [[3]], [[4]], [[5]], [[6]], [[7]], [[8]], [[9]]];
const named = Object.fromEntries(nine.map((s) => [s[0]![0]!, `s${s[0]![0]!}`]));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  act(() => render(null, document.body));
  stops.splice(0).forEach((stop) => stop());
});

it("folds the idle sessions of a long list into one row, but not the shown one or what needs you", () => {
  const { rang } = page(nine, { names: named });
  expect(names()).toEqual(["atlas", "s1", "8 idle"]);
  rang(5);
  expect(names()).toEqual(["atlas", "s1", "s5", "7 idle"]);
  expect(row("s5").querySelector(".state")!.textContent).toBe("needs you");
  click(row("idle"));
  expect(names()).toEqual(["atlas", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "7 idle"]);
  expect([row("idle").getAttribute("aria-expanded"), JSON.parse(localStorage.getItem("foo.list")!).idle]).toEqual(["true", true]);
});

it("leaves six sessions as they are", () => {
  page(nine.slice(0, 6), { names: named });
  expect(names()).toEqual(["atlas", "s1", "s2", "s3", "s4", "s5", "s6"]);
});

it("folds the host to what needs you, and remembers it", () => {
  const { rang } = page(nine.slice(0, 3), { names: named });
  rang(3);
  click(row("host"));
  expect(names()).toEqual(["atlas", "s3"]);
  expect(row("host").getAttribute("aria-expanded")).toBe("false");
  act(() => render(null, document.body));
  page(nine.slice(0, 3), { names: named });
  expect(names()).toEqual(["atlas"]);
});

it("shows the shown session's panes, through a row a tab when it has several", () => {
  page([[[1, 2]], [[3]]]);
  expect(items().map((i) => [i.dataset.key, i.getAttribute("aria-level")])).toEqual([["host", "1"], ["s1", "2"], ["p1", "3"], ["p2", "3"], ["s3", "2"]]);
  act(() => render(null, document.body));
  page([[[1, 2], [4]]]);
  expect(items().map((i) => [i.dataset.key, i.getAttribute("aria-level")])).toEqual([
    ["host", "1"], ["s1", "2"], ["t1", "3"], ["p1", "4"], ["p2", "4"], ["t4", "3"],
  ]);
});

it("has one Tab stop, and moves, folds and unfolds with the arrows", () => {
  page([[[1, 2]], [[3]]]);
  expect(tabStops()).toEqual(["s1"]);
  focus("s1");
  const seen = ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End"].map((key) => (press(key), at()));
  expect(seen).toEqual(["p1", "p2", "s3", "s3", "p2", "host", "s3"]);
  expect(tabStops()).toEqual(["s3"]);
  focus("p2");
  press("ArrowLeft");
  expect(at()).toBe("s1");
  press("ArrowLeft");
  expect([names().length, row("s1").getAttribute("aria-expanded")]).toEqual([3, "false"]);
  press("ArrowRight");
  press("ArrowRight");
  expect(at()).toBe("p1");
  focus("host");
  press("Enter");
  expect(row("host").getAttribute("aria-expanded")).toBe("false");
  press("ArrowRight");
  expect(row("host").getAttribute("aria-expanded")).toBe("true");
});

it("jumps to the next row that starts with a typed letter", () => {
  page([[[1]], [[2]], [[3]]], { names: { 1: "api", 2: "build", 3: "apple" } });
  focus("s1");
  expect(["a", "a", "B"].map((key) => (press(key), at()))).toEqual(["s3", "host", "s2"]);
});

it("renames in the row with F2, and Return keeps it and gives the row the keyboard", async () => {
  const { server, workspace } = page([[[1]], [[2]]], { names: { 1: "api" } });
  const toTerminal = vi.spyOn(workspace.arrangement, "focus");
  focus("s1");
  press("F2");
  const input = $<HTMLInputElement>('[data-key="s1"] input');
  expect([document.activeElement === input, input.value]).toEqual([true, "api"]);
  input.value = "web";
  press("Enter");
  expect(server.all("rename")).toMatchObject([{ what: { case: "session", value: 1 }, name: "web" }]);
  expect([at(), toTerminal.mock.calls]).toEqual(["s1", []]);
});

it("keeps a name being typed, and the keyboard, when another client renames or reorders", async () => {
  const { event } = page([[[1]], [[2]], [[3]]], { names: { 1: "a", 2: "b", 3: "c" } });
  focus("s2");
  press("F2");
  const input = document.activeElement as HTMLInputElement;
  input.value = "typed";
  event(0, { case: "session", value: sessionsOf([[[2]]], { 2: "theirs" })[0] });
  event(0, { case: "order", value: { sessions: [2, 3, 1] } });
  await settle();
  expect([document.activeElement === input, input.value, items().map((i) => i.querySelector(".name, h1")!.textContent)]).toEqual([true, "typed", ["atlas", "c", "a"]]);
});

it("moves a session and a tab with Alt and the arrows", () => {
  const { server } = page([[[1], [4]], [[2]], [[3]]]);
  focus("s2");
  press("ArrowUp", { altKey: true });
  press("ArrowDown", { altKey: true });
  expect(server.all("moveSession")).toMatchObject([{ session: 2, index: 0 }, { session: 2, index: 2 }]);
  focus("t4");
  press("ArrowUp", { altKey: true });
  press("ArrowDown", { altKey: true });
  expect(server.all("place")).toMatchObject([{ what: { case: "tab", value: 4 }, target: { to: { case: "tabAt", value: { session: 1, index: 0 } } } }]);
});

it("offers no renaming or reordering below version 3", () => {
  const { server } = page([[[1]], [[2]]], { version: 2 });
  focus("s1");
  press("ArrowDown", { altKey: true });
  press("F2");
  act(() => void row("s1").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  press("F10", { shiftKey: true });
  expect([server.all("moveSession"), $("input.rename"), [...document.querySelectorAll("[role^=menuitem]")].map((i) => i.firstChild!.textContent)]).toEqual([
    [], null, ["End session", "Sessions on", "Hide sessions"],
  ]);
});

it("moves the list from its menu, also from the empty part, and keeps that", () => {
  page([[[1]]]);
  act(() => void $(".rows").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  click([...document.querySelectorAll("[role=menuitem]")].find((i) => i.firstChild!.textContent === "Sessions on")!);
  click([...document.querySelectorAll("[role=menuitemradio]")].find((i) => i.firstChild!.textContent === "Bottom")!);
  expect([$(".window").className, !!$(".sidebar.bar.bottom"), JSON.parse(localStorage.getItem("foo.list")!).side]).toEqual(["window bottom", true, "bottom"]);
});

it("shows a hidden list for as long as the keyboard is in it", async () => {
  const { workspace } = page([[[1]]]);
  act(() => commands.toggleList.run());
  expect($(".sidebar")).toBeNull();
  act(() => commands.toList.run());
  await settle();
  expect([$(".sidebar").classList.contains("over"), at()]).toEqual([true, "s1"]);
  // The terminal takes it from there.
  act(() => (document.activeElement as HTMLElement).blur());
  await settle();
  expect([$(".sidebar"), peek.value, workspace.arrangement.focused.value]).toEqual([null, false, 1]);
  // Renaming from the terminal needs it too.
  act(() => void (ui.renaming.value = { session: 1 }));
  expect($(".sidebar.over input.rename")).not.toBeNull();
});

it("names each entry of a bar with its state, and moves along it with left and right", () => {
  const { rang, server } = page([[[1]], [[2]]], { names: { 1: "api", 2: "build" } });
  act(() => setPrefs({ side: "top" }));
  rang(2);
  expect(items().map((i) => [i.getAttribute("aria-label"), i.title])).toEqual([
    [null, "atlas"], [null, "api\n~/api"], ["build, needs you", "build\n~/api\nneeds you"],
  ]);
  expect($("[role=tree]").getAttribute("aria-orientation")).toBe("horizontal");
  focus("s1");
  press("ArrowRight");
  expect(at()).toBe("s2");
  press("ArrowLeft", { altKey: true });
  expect(server.all("moveSession")).toMatchObject([{ session: 2, index: 0 }]);
});

it("shows a session by its number", () => {
  const { workspace } = page(nine, { names: named });
  act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit4", ctrlKey: true, shiftKey: true })));
  expect(workspace.arrangement.focused.value).toBe(4);
});

it("draws one row for one event among 60 sessions", () => {
  const sixty: Sessions = Array.from({ length: 60 }, (_, i) => [[i + 1]]);
  const { event } = page(sixty);
  click(row("idle"));
  let drawn: string[] = [];
  const hooks = options as unknown as { __r?: (vnode: { type: { name: string }; props: { of?: string } }) => void };
  const was = hooks.__r;
  hooks.__r = (vnode) => {
    if (vnode.type.name === "Row") drawn.push(vnode.props.of!);
    was?.(vnode);
  };
  // Busy: the title spins, which its row shows.
  event(7, { case: "status", value: { program: "bash", titleByProgram: true } });
  event(7, { case: "title", value: "one" });
  drawn = [];
  event(7, { case: "title", value: "two" });
  expect(drawn).toEqual(["s7"]);
  drawn = [];
  // Nothing a row shows.
  event(30, { case: "resized", value: { cols: 90, rows: 20 } });
  expect(drawn).toEqual([]);
  hooks.__r = was;
});

it("keeps the idle row in place as the shown session changes, so that a click lands", () => {
  page(nine, { names: named });
  click(row("idle"));
  const order = () => items().map((item) => item.dataset.key);
  const was = order();
  focus("s4");
  click(row("s4"));
  expect(order()).toEqual(was);
});

it("folds what the keyboard leaves only once a press is over", async () => {
  const { rang, event } = page(nine, { names: named });
  rang(5);
  focus("s5");
  // No longer asking, it stays while the keyboard is on it.
  event(5, { case: "status", value: { program: "bash" } });
  expect(names()).toContain("s5");
  act(() => void row("s1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  focus("s1");
  await settle();
  expect(names()).toContain("s5");
  act(() => void dispatchEvent(new PointerEvent("pointerup")));
  expect(names()).not.toContain("s5");
});

it("renames the row a double-click began on, and moves no row until its time has passed", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { workspace } = page([[[1, 2]], [[3]], [[4]]]);
  const show = vi.spyOn(workspace.arrangement, "show");
  mouse(row("s3"), "click", 1);
  const held = items().map((i) => i.dataset.key);
  expect(held).toEqual(["host", "s1", "p1", "p2", "s3", "s4"]);
  // Wherever the second press lands.
  mouse(row("s4"), "click", 2);
  mouse(row("s4"), "dblclick", 2);
  expect(show.mock.calls).toEqual([[{ session: 3 }]]);
  expect(row("s3").querySelector("input")).toBeTruthy();
  act(() => void vi.advanceTimersByTime(500));
  expect(items().map((i) => i.dataset.key)).toEqual(["host", "s1", "s4"]);
  expect($('[data-key="s3"] input')).toBeTruthy();
  vi.useRealTimers();
});

it("takes the click of a press that outlasted that time, however late it follows the release", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  page([[[1, 2]], [[3]], [[4]]]);
  const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const held = () => items().map((i) => i.dataset.key);
  const press = (type: string) => act(() => void row("s4").dispatchEvent(new PointerEvent(type, { bubbles: true })));
  for (const clicks of [true, false]) {
    click(row("s1"));
    pass(500);
    mouse(row("s3"), "click", 1);
    press("pointerdown");
    pass(500);
    press("pointerup");
    // By touch, the click comes a moment after the release.
    pass(2);
    expect(held()).toEqual(["host", "s1", "p1", "p2", "s3", "s4"]);
    if (clicks) mouse(row("s4"), "click", 1);
    else pass(50);
    expect(held()).toEqual(["host", "s1", "s3", "s4"]);
    pass(500);
  }
  vi.useRealTimers();
});

it("holds the idle row's folding too, with more than six sessions", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { rang } = page(nine, { names: named });
  rang(5);
  mouse(row("s5"), "click", 1);
  expect(names()).toEqual(["atlas", "s1", "s5", "7 idle"]);
  act(() => void vi.advanceTimersByTime(500));
  expect(names()).toEqual(["atlas", "s5", "8 idle"]);
  vi.useRealTimers();
});

it("ignores the click of a drag's release, and no click of the keyboard's after it", () => {
  const { workspace } = page([[[1]], [[2]], [[3]]]);
  const show = vi.spyOn(workspace.arrangement, "show");
  const pointer = (to: EventTarget, type: string, clientY: number, buttons: number) =>
    act(() => void to.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons, clientY })));
  document.elementFromPoint ??= () => null;
  const drag = () => {
    pointer(row("s2"), "pointerdown", 0, 1);
    pointer(window, "pointermove", 40, 1);
    pointer(window, "pointerup", 40, 0);
  };
  drag();
  mouse(row("s2"), "click", 1);
  expect(show.mock.calls).toEqual([]);
  // Return and Space click with no press to count.
  mouse(row("s2"), "click", 0);
  expect(show.mock.calls).toEqual([[{ session: 2 }]]);
  // Released where no click follows.
  drag();
  mouse(row("s3"), "click", 0);
  expect(show.mock.calls).toEqual([[{ session: 2 }], [{ session: 3 }]]);
});

it("carries the keyboard over between a side and a bar, to the same row or else the Tab stop", async () => {
  page(nine, { names: named });
  const side = (to: "left" | "top") => act(() => setPrefs({ side: to }));
  click(row("idle"));
  focus("s4");
  side("top");
  await settle();
  expect([at(), !!document.activeElement!.closest(".bar")]).toEqual(["s4", true]);
  side("left");
  await settle();
  expect(at()).toBe("s4");
  // A row a bar has none of.
  focus("idle");
  side("top");
  await settle();
  expect(at()).toBe("s1");
});

/** A hidden list that the keyboard is in. */
async function peeked(sessions: Sessions) {
  const made = page(sessions);
  act(() => commands.toggleList.run());
  act(() => commands.toList.run());
  await settle();
  return made;
}

it("keeps a hidden list shown while a dialog opened from it is up", async () => {
  await peeked([[[1]], [[2]]]);
  act(() => commands.keys.run());
  act(() => $("dialog button").focus());
  await settle();
  expect($(".sidebar")).toBeTruthy();
  act(() => void (ui.dialog.value = undefined));
  await settle();
  expect(at()).toBe("s1");
});

it("goes to the pane from a dialog when the row it was opened from is gone", async () => {
  const { workspace, event } = await peeked([[[1]], [[2]]]);
  focus("s2");
  act(() => void (ui.dialog.value = { kind: "end", session: 2, name: "shell", several: false, why: "" }));
  act(() => $("dialog button").focus());
  await settle();
  event(0, { case: "sessionClosed", value: 2 });
  const toTerminal = vi.spyOn(workspace.arrangement, "focus");
  click([...document.querySelectorAll("dialog button")].find((b) => b.textContent === "Cancel")!);
  await settle();
  expect([toTerminal.mock.calls.at(-1), $(".sidebar")]).toEqual([[1], null]);
});

it("ends a name being typed in a hidden list when its session is ended elsewhere", async () => {
  const { workspace, event } = await peeked([[[1]], [[2]]]);
  focus("s2");
  press("F2");
  const toTerminal = vi.spyOn(workspace.arrangement, "focus");
  event(0, { case: "sessionClosed", value: 2 });
  await settle();
  expect([ui.renaming.value, $(".sidebar"), toTerminal.mock.calls.at(-1)]).toEqual([undefined, null, [1]]);
});

/** Ctrl+B and `key`, where the keyboard is. */
const tmux = (key: string) => {
  press("b", { ctrlKey: true, code: "KeyB" });
  press(key);
};

it("takes the prefix's keys on a row to be about that row, and closes nothing else", () => {
  const { server } = page([[[1, 2], [4]], [[5]]]);
  const closed = () => server.all("close").map((c) => c.pane);
  // No tab, and no pane.
  for (const key of ["host", "s5"]) {
    focus(key);
    tmux("x");
    tmux("&");
  }
  focus("p2");
  tmux("&");
  focus("t4");
  tmux("x");
  expect(closed()).toEqual([]);
  tmux("&");
  focus("p2");
  tmux("x");
  expect(closed()).toEqual([4, 2]);
  focus("s5");
  tmux("$");
  expect(document.activeElement!.closest("[data-key]")!.getAttribute("data-key")).toBe("s5");
  press("Escape");
  expect(at()).toBe("s5");
  focus("t4");
  tmux(",");
  expect(document.activeElement!.closest("[data-key]")!.getAttribute("data-key")).toBe("t4");
  press("Escape");
  // On a row of another kind, the current one as anywhere.
  focus("s5");
  tmux(",");
  expect(ui.renaming.value).toEqual({ tab: 1 });
  press("Escape");
  focus("p2");
  tmux("$");
  expect(document.activeElement!.closest("[data-key]")!.getAttribute("data-key")).toBe("s1");
});

it("sends the prefix twice only from a terminal", async () => {
  const { server } = page([[[1]]]);
  await settle();
  act(() => server.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  await act(() => new Promise((done) => setTimeout(done)));
  const sent = () => server.sent.flatMap((m) => ("input" in m ? [m.input] : [])).length;
  focus("s1");
  tmux("b");
  press("b", { ctrlKey: true, code: "KeyB" });
  press("b", { ctrlKey: true, code: "KeyB" });
  expect(sent()).toBe(0);
  const inside = $(".term").appendChild(document.createElement("textarea"));
  act(() => inside.focus());
  press("b", { ctrlKey: true, code: "KeyB" });
  press("b", { ctrlKey: true, code: "KeyB" });
  expect(sent()).toBe(1);
});

// Safari: the composition is over by the keydown, which only the old code tells.
it("does not take the Return that confirms a composition for the end of a name", async () => {
  const { server } = page([[[1]]]);
  focus("s1");
  press("F2");
  const input = document.activeElement as HTMLInputElement;
  input.value = "web";
  const confirm = Object.defineProperty(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }), "keyCode", { value: 229 });
  act(() => void input.dispatchEvent(confirm));
  expect([server.all("rename"), document.activeElement === input]).toEqual([[], true]);
});

const folders = () => items().map((item) => [item.dataset.key, item.querySelector(".folder")?.textContent ?? ""]).filter(([, f]) => f);

it("shows the folder's last part on rows that would read the same, and on no other", () => {
  const { event } = page([[[1]], [[2]], [[3]]], { names: { 3: "api" } });
  expect(folders()).toEqual([["s1", "api"], ["s2", "api"]]);
  event(2, { case: "cwd", value: "/home/ann" });
  expect(folders()).toEqual([["s1", "api"], ["s2", "~"]]);
  // Only letters of the name, and only the name is renamed.
  expect(row("s1").getAttribute("aria-label")).toBe("bash, api");
  focus("s3");
  press("b");
  expect(at()).toBe("s1");
  press("F2");
  expect((document.activeElement as HTMLInputElement).value).toBe("bash");
  press("Escape");
  // No longer the same.
  event(0, { case: "session", value: sessionsOf([[[1]]], { 1: "build" })[0] });
  expect([folders(), row("s2").getAttribute("aria-label")]).toEqual([[], null]);
});

it("shows ~ for the home the host told of, and the folder's name where it told none", () => {
  page([[[1]], [[2]]], { home: "/home/ann/api" });
  expect(folders()).toEqual([["s1", "~"], ["s2", "~"]]);
  act(() => render(null, document.body));
  const { event } = page([[[1]], [[2]]], { home: "" });
  event(2, { case: "cwd", value: "/home/ann" });
  expect(folders()).toEqual([["s1", "api"], ["s2", "ann"]]);
});

it("does the same for panes of one session, and for the entries of a bar", () => {
  page([[[1, 2]], [[3]]], { names: { 1: "work", 3: "other" } });
  expect(folders()).toEqual([["p1", "api"], ["p2", "api"]]);
  act(() => render(null, document.body));
  act(() => setPrefs({ side: "top" }));
  page([[[1]], [[2]], [[3]]], { names: { 3: "api" } });
  expect(folders()).toEqual([["s1", "api"], ["s2", "api"]]);
  expect(row("s1").getAttribute("aria-label")).toBe("bash, api");
});

it("brings the row that gets the keyboard wholly into sight", () => {
  page(nine.slice(0, 3), { names: named });
  const seen = vi.fn();
  row("s2").scrollIntoView = seen;
  focus("s2");
  expect(seen).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
});

it("tells the panes' sizes once for a width dragged, or stepped by keys", async () => {
  const { server, views } = page([[[1]]]);
  await settle();
  act(() => server.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  const frame = () => act(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
  await frame();
  const told = () => server.all("resize").map((r) => r.cols);
  const before = told().length;
  /** The list's width changes what fits. */
  const fits = async (cols: number) => {
    views[0]!.view.fits = { ...views[0]!.view.fits, cols };
    views[0]!.resize();
    await frame();
  };
  const sizer = $(".sizer");
  sizer.setPointerCapture = () => {};
  const pointer = (to: EventTarget, type: string, clientX: number, buttons: number) =>
    act(() => void to.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons, clientX })));
  pointer(sizer, "pointerdown", 280, 1);
  pointer(window, "pointermove", 300, 1);
  await fits(70);
  pointer(window, "pointermove", 320, 1);
  await fits(60);
  expect(told().slice(before)).toEqual([]);
  pointer(window, "pointerup", 320, 0);
  await frame();
  expect(told().slice(before)).toEqual([60]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const key = () => act(() => void sizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  const step = async (cols: number) => {
    key();
    views[0]!.view.fits = { ...views[0]!.view.fits, cols };
    views[0]!.resize();
    await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
    act(() => void vi.advanceTimersByTime(150));
  };
  await step(55);
  await step(50);
  expect(told().slice(before)).toEqual([60]);
  act(() => void vi.advanceTimersByTime(50));
  vi.useRealTimers();
  await frame();
  expect(told().slice(before)).toEqual([60, 50]);
});

it("adds up a trackpad's small steps on a bar to a line", () => {
  act(() => setPrefs({ side: "top" }));
  page(nine, { names: named });
  act(() => setPrefs({ side: "top" }));
  const strip = $(".strip");
  const wheel = (deltaY: number) => act(() => void strip.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true })));
  const at = () => strip.scrollTop;
  wheel(8);
  wheel(8);
  wheel(8);
  expect(at()).toBe(0);
  wheel(8);
  expect(at()).toBe(30);
  wheel(100);
  expect(at()).toBe(60);
  wheel(-100);
  expect(at()).toBe(30);
});

it("writes only what it changes over what another page has kept", () => {
  page([[[1]]]);
  localStorage.setItem("foo.list", JSON.stringify({ side: "right", idle: true }));
  act(() => setPrefs({ width: 300 }));
  expect(JSON.parse(localStorage.getItem("foo.list")!)).toEqual({ side: "right", idle: true, width: 300 });
});

it("goes back to the terminal with Escape, once a menu and a name are done", async () => {
  const { workspace } = page([[[1]], [[2]]]);
  const toTerminal = vi.spyOn(workspace.arrangement, "focus");
  focus("s1");
  press("F10", { shiftKey: true });
  press("Escape");
  expect([at(), toTerminal.mock.calls]).toEqual(["s1", []]);
  press("F2");
  press("Escape");
  await settle();
  expect([at(), toTerminal.mock.calls]).toEqual(["s1", []]);
  press("Escape");
  expect(toTerminal.mock.calls).toEqual([[1]]);
  act(() => $(".sizer").focus());
  press("Escape");
  expect(toTerminal.mock.calls).toEqual([[1], [1]]);
});

it("trims a name, and keeps 256 bytes of it and no part of a character", () => {
  const { server } = page([[[1]]], { names: { 1: "api" } });
  const name = (typed: string) => {
    focus("s1");
    press("F2");
    const input = document.activeElement as HTMLInputElement;
    input.value = typed;
    act(() => void input.dispatchEvent(new Event("input", { bubbles: true })));
    const shown = input.value;
    press("Enter");
    return shown;
  };
  // 86 of three bytes: 85 and the one byte before them fit.
  expect(name("a" + "語".repeat(86))).toBe("a" + "語".repeat(85));
  expect(name("🚀".repeat(70))).toBe("🚀".repeat(64));
  name("  web  ");
  name(" api ");
  expect(server.all("rename").map((r) => r.name)).toEqual(["a" + "語".repeat(85), "🚀".repeat(64), "web"]);
});

it("keeps the row's icon by the name field, and says which entry is the current one", () => {
  page([[[1]], [[2]]]);
  expect(items().map((i) => i.getAttribute("aria-selected"))).toEqual([null, "true", null]);
  focus("s2");
  press("F2");
  expect($('[data-key="s2"]').querySelector("svg")).toBeTruthy();
  act(() => render(null, document.body));
  act(() => setPrefs({ side: "top" }));
  page([[[1]]]);
  act(() => setPrefs({ side: "top" }));
  expect(row("host").getAttribute("aria-haspopup")).toBe("menu");
});

const keys = () => items().map((i) => i.dataset.key);
const button = (el: Element, type: string) => act(() => void el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons: type === "pointerdown" ? 1 : 0 })));

it("moves no row under a press that is down as the double-click's time ends", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { workspace } = page([[[1, 2]], [[3]], [[4]]]);
  const show = vi.spyOn(workspace.arrangement, "show");
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  mouse(row("s3"), "click", 1);
  wait(400);
  button(row("s4"), "pointerdown");
  wait(200);
  expect(keys()).toEqual(["host", "s1", "p1", "p2", "s3", "s4"]);
  button(row("s4"), "pointerup");
  mouse(row("s4"), "click", 1);
  wait(0);
  expect(show.mock.calls.at(-1)).toEqual([{ session: 4 }]);
  // The click's own time.
  expect(keys()).toContain("s3");
  wait(500);
  // With no click to follow, the release or the cancel ends it.
  for (const type of ["pointercancel", "pointerup"]) {
    mouse(row("s1"), "click", 1);
    wait(500);
    mouse(row("s3"), "click", 1);
    wait(400);
    button(row("s4"), "pointerdown");
    wait(200);
    expect(keys()).toContain("p1");
    button(row("s4"), type);
    wait(50);
    expect(keys()).toEqual(["host", "s1", "s3", "s4"]);
  }
  vi.useRealTimers();
});

for (const [what, answer] of [["another client ends it", "Cancel"], ["its program exits", "End"]] as const) {
  it(`leaves the list one Tab stop when the focused row goes under its dialog as ${what}`, async () => {
    const { event } = page([[[1]], [[2]], [[3]]]);
    focus("s3");
    if (answer === "End") act(() => void (ui.dialog.value = { kind: "end", session: 3, name: "bash", several: false, why: "" }));
    else act(() => commands.keys.run());
    act(() => $("dialog button").focus());
    await settle();
    if (answer === "End") event(3, { case: "exited", value: 0 });
    event(0, { case: "sessionClosed", value: 3 });
    if (answer === "End") click([...document.querySelectorAll("dialog button")].find((b) => b.textContent === "End")!);
    else act(() => void (ui.dialog.value = undefined));
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(tabStops()).toHaveLength(1);
    act(() => commands.toList.run());
    expect(at()).toBe(tabStops()[0]);
  });
}

it("scrolls a scrolled list to its top on Home", () => {
  page(nine, { names: named });
  focus("s1");
  $(".rows").scrollTop = 200;
  press("Home");
  expect([at(), $(".rows").scrollTop]).toEqual(["host", 0]);
});
