// @vitest-environment happy-dom
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, ui } from "../commands.ts";
import { Attached_Mode, ListReplySchema, type PaneInfo } from "../gen/foo_pb.ts";
import type { Link, LinkState } from "../link/link.ts";
import { panesOf } from "../model/status.ts";
import type { FooClient } from "../wire/client.ts";
import type { ViewEvents } from "../term/view.ts";
import { connection, FakeView } from "../testing.ts";
import { Workspace } from "../workspace.ts";
import { App } from "./App.tsx";

const HOSTILE = '<img src=x onerror="alert(1)">';
const pane = (id: number, more: Partial<PaneInfo> = {}) =>
  ({ pane: id, name: "shell", title: "", cwd: "/home/ann/api", asksSecret: false, ...more }) as PaneInfo;

/** The page on a real workspace, whose server is the test. */
function fake(...panes: PaneInfo[]) {
  const workspace = new Workspace();
  const server = connection(workspace.events);
  server.client.home = "/home/ann";
  const link = {
    client: signal<FooClient | undefined>(server.client),
    state: signal<LinkState>("online"),
    serverUp: signal(true),
    host: signal({ name: "atlas", user: "ann" }),
    error: signal(""),
    typing: signal(false),
    outdated: signal(false),
    hostId: "h",
    startServer: vi.fn(),
    logout: vi.fn(),
  };
  stops.push(workspace.follow(link));
  const listed = (to: typeof server, ...panes: PaneInfo[]) =>
    act(() => to.say({ case: "listReply", value: { panes } }, to.all("list")[0]!.id));
  listed(server, ...panes);
  const event = (pane: number, kind: object) => act(() => server.say({ case: "event", value: { pane, kind: kind as never } }));
  const views: FakeView[] = [];
  const events: ViewEvents[] = [];
  const terminals = {
    createView: (_: HTMLElement, on: ViewEvents) => (events.push(on), views.push(new FakeView()), views.at(-1)!),
    loadFont: () => Promise.resolve(),
  };
  const draw = () => act(() => render(<App link={link as unknown as Link} workspace={workspace} terminals={terminals} />, document.body));
  const stream = () => workspace.streams.of(workspace.arrangement.focused.value)!;
  return { link, workspace, server, listed, event, views, events, draw, stream };
}
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".row")];
/** The pane on screen that has the focus. */
const focused = () => $(".pane.focused");
const password = () => $<HTMLInputElement>(".slot:not([hidden]) input[type=password]");
const key = (target: Element, init: KeyboardEventInit) =>
  act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));

let stops: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  // happy-dom draws no dialogs.
  HTMLDialogElement.prototype.showModal ??= function () {};
});
afterEach(() => {
  act(() => render(null, document.body));
  stops.splice(0).forEach((stop) => stop());
});

it("says how to mend a server too far from the page in version", () => {
  const { link, draw } = fake();
  link.outdated.value = true;
  draw();
  expect($("main [role=alert]").textContent).toBe(
    "This page and the Foo server on the host are too far apart in version. " +
      "Restart the server with foo server stop and foo server start. The programs in your sessions keep running.",
  );
});

it("titles are shown as text", () => {
  const { draw } = fake(pane(1, { title: HOSTILE, cwd: HOSTILE }));
  draw();
  expect($("img")).toBeNull();
  expect($(".row .name").textContent).toBe(HOSTILE);
  expect(focused().querySelector("h2")!.textContent).toBe(HOSTILE);
  expect($(".row").title).toBe(`${HOSTILE}\n${HOSTILE}`);
  expect(document.title).toBe(`${HOSTILE} · atlas`);
});

it("shows a row for each session, and the shown one's pane", () => {
  const { draw, workspace } = fake(pane(1, { title: "ann@atlas: ~/api" }), pane(2, { name: "htop", asksSecret: true }));
  draw();
  expect(rows().map((r) => r.textContent)).toEqual(["shell", "htopneeds you"]);
  expect(rows().map((r) => r.querySelector("svg")!.getAttribute("data-icon"))).toEqual(["shell", "monitor"]);
  expect(rows().map((r) => r.getAttribute("aria-current"))).toEqual(["true", null]);
  expect($(".pane header").textContent).toBe("atlasshell~/api");
  act(() => rows()[1]!.click());
  expect(workspace.arrangement.focused.value).toBe(2);
});

it("keeps the window, and the terminal, while reconnecting", async () => {
  const { draw, link, views } = fake(pane(1));
  draw();
  await vi.waitFor(() => expect(views).toHaveLength(1));
  act(() => void (link.state.value = "offline"));
  expect($(".host p").textContent).toBe("Reconnecting…");
  act(() => void (link.error.value = "no room"));
  expect($(".host p").textContent).toBe("Reconnecting…");
  act(() => void (link.state.value = "connecting"));
  expect($(".window")).not.toBeNull();
  expect(views[0]!.disposed).toBe(false);
});

it("creates a session with the keyboard shortcut, and gets back to the list", () => {
  const { draw, workspace } = fake(pane(1));
  const create = vi.spyOn(workspace, "create");
  draw();
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true });
  expect(create).toHaveBeenCalledOnce();
  key(document.body, { code: "KeyS", altKey: true, shiftKey: true });
  expect(document.activeElement).toBe(rows()[0]);
});

it("ends a session from the row's menu, asking first", () => {
  const { draw, server } = fake(pane(1, { name: "build" }));
  draw();
  rows()[0]!.focus();
  key(rows()[0]!, { key: "F10", shiftKey: true });
  const item = $<HTMLButtonElement>('[role="menuitem"]');
  expect(document.activeElement).toBe(item);
  key(item, { key: "Escape" });
  expect($('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(rows()[0]);

  act(() => void rows()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  act(() => $<HTMLButtonElement>('[role="menuitem"]').click());
  expect($("dialog p").textContent).toBe("End build? The program in it will be closed.");
  expect(server.all("kill")).toEqual([]);
  act(() => $<HTMLButtonElement>("dialog .primary").click());
  expect(server.all("kill")).toMatchObject([{ pane: 1 }]);
  expect($("dialog")).toBeNull();
});

it("keeps a menu inside the window", () => {
  const { draw } = fake(pane(1));
  draw();
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 180, height: 40 } as DOMRect);
  const at = { bubbles: true, cancelable: true, clientX: innerWidth - 5, clientY: innerHeight - 5 };
  act(() => void rows()[0]!.dispatchEvent(new MouseEvent("contextmenu", at)));
  const menu = $('[role="menu"]');
  expect([menu.style.left, menu.style.top]).toEqual([`${innerWidth - 188}px`, `${innerHeight - 48}px`]);
  vi.restoreAllMocks();
});

it("takes a held shortcut once", () => {
  const { draw, workspace } = fake(pane(1));
  const create = vi.spyOn(workspace, "create");
  draw();
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true });
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true, repeat: true });
  expect(create).toHaveBeenCalledOnce();
});

it("puts the focus on a neighbouring row after ending a session", () => {
  const { draw, event } = fake(pane(1), pane(2), pane(3));
  draw();
  const end = (row: number) => {
    rows()[row]!.focus();
    key(rows()[row]!, { key: "F10", shiftKey: true });
    act(() => $<HTMLButtonElement>('[role="menuitem"]').click());
    act(() => $<HTMLButtonElement>("dialog .primary").click());
  };
  end(1);
  expect(document.activeElement).toBe(rows()[2]);
  event(2, { case: "exited", value: 0 });
  expect(document.activeElement).toBe(rows()[1]);
  end(1);
  expect(document.activeElement).toBe(rows()[0]);
});

it("has Log out in the host block's menu", () => {
  const { draw, link } = fake();
  draw();
  key($(".sidebar .host"), { key: "ContextMenu" });
  expect($('[role="menuitem"]').textContent).toBe("Log out");
  act(() => $<HTMLButtonElement>('[role="menuitem"]').click());
  expect(link.logout).toHaveBeenCalled();
});

it("opens the password field with ⇧⌥P, and when the shown session asks", async () => {
  const { draw, stream, event } = fake(pane(1, { canCheckSecret: true }));
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  act(() => void (stream().state.value = "live"));
  event(1, { case: "asksSecret", value: true });
  expect($(".ask .who input")).toHaveProperty("value", "ann@atlas");
  key(password(), { key: "Escape" });
  expect($(".ask")).toBeNull();
  event(1, { case: "asksSecret", value: false });
  key(document.body, { code: "KeyP", altKey: true, shiftKey: true });
  expect($(".ask").textContent).toContain("Foo can't check this prompt.");
});

it("keeps an ended session's pane while its field holds typing", async () => {
  const { draw, stream, event, views } = fake(pane(1, { name: "done", canCheckSecret: true }), pane(2));
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  act(() => void (stream().state.value = "live"));
  event(1, { case: "asksSecret", value: true });
  password().value = "half";
  event(1, { case: "exited", value: 0 });
  expect(focused().querySelector("h2")!.textContent).toBe("done");
  expect($(".ask [role=status]").textContent).toBe("The session ended. Nothing was sent.");
  expect([views.length, rows().length]).toEqual([1, 1]);
  key(password(), { key: "Escape" });
  await vi.waitFor(() => expect(focused().querySelector("h2")!.textContent).toBe("shell"));
  expect(views[0]!.disposed).toBe(true);
});

/** The shown session, on screen, with its stream and what its terminal says. */
async function onScreen() {
  const all = fake(pane(1, { canCheckSecret: true }));
  all.draw();
  await vi.waitFor(() => expect(all.stream()).toBeDefined());
  const stream = all.stream();
  act(() => void (stream.state.value = "live"));
  const chord = () => key(document.body, { code: "KeyP", altKey: true, shiftKey: true });
  return { ...all, stream, chord };
}

it("tells the program of no return to a terminal it never heard was left", async () => {
  const { stream, events, chord } = await onScreen();
  const focused = vi.spyOn(stream, "focused").mockImplementation(() => {});
  const [out, back] = [new Uint8Array([1]), new Uint8Array([2])];
  chord();
  events[0]!.focus(false, out);
  key(password(), { key: "Escape" });
  events[0]!.focus(true, back);
  events[0]!.focus(false, out);
  events[0]!.focus(true, back);
  expect(focused.mock.calls).toEqual([
    [false, undefined],
    [true, undefined],
    [false, out],
    [true, back],
  ]);
});

it("gives a row its focus only once the dialog lets the page have it", () => {
  // A modal dialog leaves everything outside it unable to take the focus.
  let modal = false;
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(() => void (modal = true));
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(() => void (modal = false));
  const { draw } = fake(pane(1), pane(2));
  draw();
  const [first, second] = rows() as [HTMLButtonElement, HTMLButtonElement];
  const taken: boolean[] = [];
  for (const row of [first, second]) {
    const focus = row.focus.bind(row);
    vi.spyOn(row, "focus").mockImplementation(() => (taken.push(!modal), focus()));
  }
  // Cancel gives the row back its focus; End gives it to the next.
  for (const [choice, row] of [["button:not(.primary)", first], [".primary", second]] as const) {
    first.focus();
    act(() => void first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    act(() => $<HTMLButtonElement>("[role=menuitem]").click());
    act(() => $<HTMLButtonElement>(`dialog ${choice}`).click());
    expect(taken.at(-1)).toBe(true);
    expect(document.activeElement).toBe(row);
  }
});

it("leaves ⇧⌥P alone while a menu or a dialog is open", async () => {
  const { chord } = await onScreen();
  key(rows()[0]!, { key: "F10", shiftKey: true });
  chord();
  expect($(".ask")).toBeNull();
  act(() => $<HTMLButtonElement>('[role="menuitem"]').click());
  chord();
  expect($(".ask")).toBeNull();
  act(() => $<HTMLButtonElement>("dialog button:not(.primary)").click());
  chord();
  expect($(".ask")).not.toBeNull();
});

it("leaves the keyboard alone for a session shown without it", async () => {
  const { draw, workspace, views, stream } = fake(pane(1), pane(2));
  workspace.arrangement.show({ session: 2 }, false);
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  expect(views[0]!.log).not.toContain("focus");
});

it("keeps a typed-into field when a new connection no longer lists its session", async () => {
  const more = { session: 0, tab: 0, canCheckSecret: true };
  const { draw, link, workspace, server: first, listed, views } = fake(pane(1, { ...more, asksSecret: true }), pane(2, more));
  draw();
  await vi.waitFor(() => expect(first.all("attach")).toHaveLength(1));
  first.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.SCREEN_TEXT, cols: 80, rows: 24 } }, first.all("attach")[0]!.id);
  first.snapshot(1, "");
  await vi.waitFor(() => expect(password()).not.toBeNull());
  password().value = "half";
  act(() => first.say({ case: "event", value: { pane: 1, kind: { case: "asksSecret", value: false } } }));

  act(() => void (link.client.value = undefined));
  const next = connection(workspace.events);
  act(() => void (link.client.value = next.client));
  listed(next, pane(2, more));
  expect([workspace.arrangement.focused.value, workspace.model.panes.value.has(1), views.length]).toEqual([1, false, 1]);
  expect($(".ask [role=status]").textContent).toBe("The program stopped asking. Nothing was sent.");
});

it("shows a session's tabs when it has several, and places its panes", async () => {
  const workspaceOf = fake();
  const { draw, workspace, server, views } = workspaceOf;
  server.client.version = 3;
  const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
  const split = { weight: 1, kind: { case: "split" as const, value: { split: 9, children: [leaf(1), leaf(2)] } } };
  const tabs = [{ tab: 1, root: split }, { tab: 3, name: "logs", root: leaf(3) }];
  act(() => void workspace.events.list!({ panes: [pane(1), pane(2), pane(3)], sessions: [{ session: 1, name: "", tabs }], nowMs: 0n } as never));
  draw();
  await vi.waitFor(() => expect(views).toHaveLength(2));
  const slots = () => [...document.querySelectorAll<HTMLElement>(".slot:not([hidden])")].map((s) => [s.style.left, s.style.width]);
  expect(slots()).toEqual([["0%", "50%"], ["50%", "50%"]]);
  const names = () => [...document.querySelectorAll<HTMLButtonElement>(".tabs button")];
  expect(names().map((b) => [b.textContent, b.getAttribute("aria-current")])).toEqual([["0 shell", "true"], ["1 logs", null]]);
  const cards = [...document.querySelectorAll(".slot")];
  act(() => names()[1]!.click());
  await vi.waitFor(() => expect(views).toHaveLength(3));
  expect(slots()).toEqual([["0%", "100%"]]);
  // The others stay as they were, hidden.
  expect([...document.querySelectorAll(".slot")].slice(0, 2)).toEqual(cards);
  expect(views.some((view) => view.disposed)).toBe(false);
});

it("counts a terminal's focus as use, and not one that the page gave it", async () => {
  const { draw, workspace, views, events, stream } = fake(pane(1), pane(2));
  const use = vi.spyOn(workspace, "use");
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  // The terminal says it has the keyboard when the page gives it.
  views[0]!.focus = () => events[0]!.focus(true);
  act(() => void rows()[0]!.click());
  expect(use).not.toHaveBeenCalled();
  act(() => events[0]!.focus(true));
  expect(use).toHaveBeenCalledOnce();
});

/** A split by another client, and the field of pane 1 with text in it. */
async function typing() {
  const all = fake();
  const { draw, workspace, server, views, stream } = all;
  server.client.version = 3;
  const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
  const split = { weight: 1, kind: { case: "split" as const, value: { split: 9, children: [leaf(2), leaf(1)] } } };
  const session = (session: number, root: object) => ({ session, name: "", tabs: [{ tab: session, root }] });
  const event = (pane: number, kind: object) => act(() => server.say({ case: "event", value: { pane, kind: kind as never } }));
  const panes = [pane(1, { canCheckSecret: true })];
  act(() => void workspace.events.list!({ panes, sessions: [session(1, leaf(1))], nowMs: 0n } as never));
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  act(() => void (stream().state.value = "live"));
  event(1, { case: "asksSecret", value: true });
  const field = password();
  field.value = "half";
  expect(document.activeElement).toBe(field);
  const kept = () => [password() === field, field.value, views[0]!.disposed];

  // Split: the pane moves and shrinks, and its field stays.
  event(2, { case: "created", value: pane(2) });
  event(0, { case: "session", value: session(1, split) });
  await vi.waitFor(() => expect(views).toHaveLength(2));
  expect([...kept(), document.activeElement === field]).toEqual([true, "half", false, true]);
  /** Another client moves pane 1 to a session of its own. */
  const move = () => {
    event(0, { case: "session", value: session(1, leaf(2)) });
    event(0, { case: "session", value: session(5, leaf(1)) });
  };
  const panesShown = () => [...document.querySelectorAll<HTMLElement>(".slot:not([hidden]) .pane")].map((p) => p.dataset.pane);
  return { ...all, field, kept, move, panesShown };
}

it("follows a moved pane whose field is typed in, and the keyboard stays with it after Return", async () => {
  const { workspace, views, field, kept, move, panesShown } = await typing();
  move();
  expect([...kept(), document.activeElement === field]).toEqual([true, "half", false, true]);
  expect([panesShown(), workspace.arrangement.focused.value]).toEqual([["1"], 1]);
  const before = views[0]!.log.filter((line) => line === "focus").length;
  // Closed, the terminal has the keyboard.
  await act(async () => void key(field, { key: "Escape" }));
  await vi.waitFor(() => expect(password()).toBeNull());
  // What is typed next goes where the password went.
  expect([panesShown(), workspace.arrangement.focused.value]).toEqual([["1"], 1]);
  expect(views[0]!.log.filter((line) => line === "focus").length).toBeGreaterThan(before);
  expect(views[1]!.log).not.toContain("focus");
});

it("never remounts or closes a field with text in it, whatever another client does to the layout", async () => {
  const { workspace, views, field, kept, move, panesShown } = await typing();
  // The keyboard is elsewhere: the pane keeps its place.
  act(() => rows()[0]!.focus());
  views[0]!.keyboard = false;
  move();
  expect(kept()).toEqual([true, "half", false]);
  expect(panesShown()).toEqual(["1", "2"]);

  // Back in the field the person closes it, and goes where the pane went.
  await act(async () => void field.focus());
  // The field gives it to the terminal as it closes.
  views[0]!.keyboard = true;
  await act(async () => void key(field, { key: "Escape" }));
  await vi.waitFor(() => expect(password()).toBeNull());
  expect([panesShown(), workspace.arrangement.focused.value]).toEqual([["1"], 1]);
});

it("opens the field of the focused pane alone with ⇧⌥P", async () => {
  const more = { canCheckSecret: true };
  const { draw, workspace, server, views } = fake();
  server.client.version = 3;
  const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
  const root = { weight: 1, kind: { case: "split" as const, value: { split: 9, children: [leaf(1), leaf(2)] } } };
  const sessions = [{ session: 1, name: "", tabs: [{ tab: 1, root }] }];
  act(() => void workspace.events.list!({ panes: [pane(1, more), pane(2, more)], sessions, nowMs: 0n } as never));
  draw();
  await vi.waitFor(() => expect(views).toHaveLength(2));
  act(() => [1, 2].forEach((id) => void (workspace.streams.of(id)!.state.value = "live")));
  key(document.body, { code: "KeyP", altKey: true, shiftKey: true });
  expect([...document.querySelectorAll(".ask")].map((ask) => ask.closest<HTMLElement>(".pane")!.dataset.pane)).toEqual(["1"]);
});

it.each([
  [true, true],
  [false, false],
])("starts the panes of a new server instance afresh, with the keyboard only if a terminal had it: %s", async (had, takes) => {
  const { draw, link, workspace, server, views } = fake();
  const start = (to: typeof server, instance: string) => {
    to.client.version = 3;
    to.client.instance = instance;
  };
  start(server, "abc");
  const leaf = { weight: 1, kind: { case: "pane" as const, value: 1 } };
  const reply = { panes: [pane(1)], sessions: [{ session: 1, name: "", tabs: [{ tab: 1, root: leaf }] }], nowMs: 0n };
  act(() => void workspace.events.list!(reply as never));
  draw();
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  server.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 7n, cols: 80, rows: 24 } });
  views[0]!.keyboard = had;

  act(() => void (link.client.value = undefined));
  const next = connection(workspace.events);
  start(next, "xyz");
  act(() => void (link.client.value = next.client));
  // Nothing is asked of the old terminal.
  await new Promise((done) => setTimeout(done));
  expect(next.all("attach")).toEqual([]);
  expect(views[0]!.disposed).toBe(true);

  act(() => void workspace.events.list!(reply as never));
  await vi.waitFor(() => expect(next.all("attach")).toHaveLength(1));
  expect(next.all("attach")[0]!.haveSeq).toBeUndefined();
  expect([views.length, views[1]!.log.includes("focus")]).toEqual([2, takes]);
});

// Arranging panes.

const leaf = (id: number, weight = 5000) => ({ weight, kind: { case: "pane" as const, value: id } });
const row = (...ids: number[]) =>
  ids.length === 1 ? leaf(ids[0]!) : { weight: 5000, kind: { case: "split" as const, value: { split: 9, children: ids.map((id) => leaf(id)) } } };
const idle = { status: {}, cwd: "/srv" };

/** Sessions of version 3, each a list of tabs, each a row of panes; all cards made. */
async function arranged(...sessions: number[][][]) {
  const made = fake();
  const { server, workspace, views, draw } = made;
  server.client.version = 3;
  const ids = sessions.flat(2);
  const list = {
    panes: ids.map((id) => pane(id, idle as never)),
    sessions: sessions.map((tabs) => ({ session: tabs[0]![0]!, name: "", tabs: tabs.map((p) => ({ tab: p[0]!, root: row(...p) })) })),
    nowMs: 0n,
  };
  act(() => workspace.events.list!(create(ListReplySchema, list)));
  draw();
  await vi.waitFor(() => expect(views.length).toBe(sessions[0]![0]!.length));
  await vi.waitFor(() => expect(server.all("attach").length).toBe(views.length));
  const answer = (kind: "close" | "endSession" | "swap" | "create" | "place" | "setWeights" | "rename", body: object, at = -1) =>
    act(async () => {
      server.say(body as never, server.all(kind).at(at)!.id);
      await new Promise((done) => setTimeout(done));
    });
  const event = (pane: number, kind: object) => act(() => server.say({ case: "event", value: { pane, kind: kind as never } }));
  return { ...made, answer, event };
}

/** A key pressed where the keyboard is; whether the page took it from what is there. */
function press(key: string, init: KeyboardEventInit & { at?: number } = {}, target: Element = document.body): boolean {
  let reached = false;
  const hear = () => (reached = true);
  target.addEventListener("keydown", hear);
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init });
  if (init.at !== undefined) Object.defineProperty(event, "timeStamp", { value: init.at });
  act(() => void target.dispatchEvent(event));
  target.removeEventListener("keydown", hear);
  return !reached;
}
const prefix = (more: KeyboardEventInit = {}, target?: Element) => press("b", { ctrlKey: true, code: "KeyB", ...more }, target);
const after = (key: string, init: KeyboardEventInit = {}) => {
  prefix();
  return press(key, init);
};
const inputs = (server: ReturnType<typeof connection>) => server.sent.flatMap((m) => ("input" in m ? [m.input] : []));
const mode = () => focused().querySelector(".mode")!.textContent;

it("takes the key after the prefix, and nothing of it reaches what has the keyboard", async () => {
  const { server } = await arranged([[1]]);
  const box = document.body.appendChild(document.createElement("textarea"));
  expect(press("%", {}, box)).toBe(false);
  expect(prefix({}, box)).toBe(true);
  expect(mode()).toBe("Ctrl+B");
  // Modifiers alone and keys let go do not end it.
  expect(press("Shift", { shiftKey: true }, box)).toBe(false);
  act(() => void box.dispatchEvent(new KeyboardEvent("keyup", { key: "b", bubbles: true })));
  expect(press("%", { shiftKey: true }, box)).toBe(true);
  expect(mode()).toBe("");
  // Nor what a browser makes of the key after its keydown.
  for (const type of ["keypress", "beforeinput", "input"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    let heard = false;
    box.addEventListener(type, () => (heard = true), { once: true });
    act(() => void box.dispatchEvent(event));
    expect([type, heard]).toEqual([type, false]);
  }
  expect(server.all("create").map((c) => c.target?.to)).toEqual([
    expect.objectContaining({ case: "beside", value: expect.objectContaining({ pane: 1, down: false }) }),
  ]);
  box.remove();
});

it("sends one Ctrl+B for the prefix twice, and nothing for one ended by Escape or an unknown key", async () => {
  const { server } = await arranged([[1]]);
  const terminal = document.querySelector(".term")!;
  prefix({}, terminal);
  // Held down.
  expect(prefix({ repeat: true }, terminal)).toBe(true);
  expect(inputs(server)).toEqual([]);
  expect(prefix({}, terminal)).toBe(true);
  expect(inputs(server)).toEqual(["\u0002"]);
  expect(press("%")).toBe(false);

  for (const key of ["Escape", "q", "["]) {
    expect([after(key), mode()]).toEqual([true, ""]);
    expect(press("%")).toBe(false);
  }
  prefix();
  act(() => void dispatchEvent(new Event("blur")));
  expect([mode(), press("%")]).toEqual(["", false]);
  expect([inputs(server), server.all("create")]).toEqual([["\u0002"], []]);
});

it("reads a composing keyboard's character, and the dead key of a double quote", async () => {
  const { server } = await arranged([[1]]);
  expect(after("Process")).toBe(true);
  const box = document.body.appendChild(document.createElement("textarea"));
  box.value = "%";
  // happy-dom drops a composition's data.
  const ended = Object.defineProperty(new Event("compositionend", { bubbles: true }), "data", { value: "%" });
  act(() => void box.dispatchEvent(ended));
  expect([box.value, mode()]).toEqual(["", ""]);
  expect(after("Dead", { code: "Quote", shiftKey: true })).toBe(true);
  // The Space that would have made the character.
  expect(press(" ")).toBe(true);
  expect(press(" ")).toBe(false);
  expect(server.all("create").map((c) => (c.target!.to.value as { down: boolean }).down)).toEqual([false, true]);
  box.remove();
});

it("takes the whole of a composition that began after the prefix", async () => {
  const { server, workspace } = await arranged([[1, 2]]);
  const box = document.body.appendChild(document.createElement("textarea"));
  /** An event of the input method; whether the page took it. */
  const ime = (type: string, data = "", isComposing = true) => {
    let reached = false;
    const hear = () => (reached = true);
    box.addEventListener(type, hear);
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { data: { value: data }, isComposing: { value: isComposing } });
    act(() => void box.dispatchEvent(event));
    box.removeEventListener(type, hear);
    return !reached;
  };
  const composing = (key: string) => press(key, { code: "KeyZ", isComposing: true }, box);
  prefix();
  expect([composing("Process"), ime("compositionstart"), ime("compositionupdate", "z"), ime("input", "z")]).toEqual([true, true, true, true]);
  expect(workspace.arrangement.zoomed.value).toBe(1);
  // The person goes on composing: all of it is still the page's.
  act(() => void dispatchEvent(new KeyboardEvent("keyup", { key: "z", code: "KeyZ" })));
  box.value = "zz";
  expect([composing("Process"), ime("beforeinput", "zz"), ime("input", "zz"), composing(" ")]).toEqual([true, true, true, true]);
  expect([ime("compositionend", "zz"), box.value]).toEqual([true, ""]);
  // Firefox's `input` after the end.
  expect(ime("input", "zz", false)).toBe(true);
  expect([press("a", { code: "KeyA" }, box), ime("input", "a", false)]).toEqual([false, false]);
  expect(inputs(server)).toEqual([]);
  box.remove();
});

it("clears a composition only at its end, and takes the next one as the person's own", async () => {
  const { workspace } = await arranged([[1, 2]]);
  const box = document.body.appendChild(document.createElement("textarea"));
  const ime = (type: string, data = "", isComposing = true) => {
    let reached = false;
    const hear = () => (reached = true);
    box.addEventListener(type, hear);
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { data: { value: data }, isComposing: { value: isComposing } });
    act(() => void box.dispatchEvent(event));
    box.removeEventListener(type, hear);
    return !reached;
  };
  prefix();
  press("Process", { code: "KeyZ", isComposing: true }, box);
  box.value = "z";
  expect([ime("compositionstart"), ime("input", "z"), box.value]).toEqual([true, true, "z"]);
  expect(workspace.arrangement.zoomed.value).toBe(1);
  // It was dropped with no end: two more words come through whole.
  for (const word of ["ni", "go"]) {
    press("Process", { code: "KeyN", isComposing: true }, box);
    box.value = word;
    expect([ime("compositionstart"), ime("input", word), ime("compositionend", word), box.value]).toEqual([false, false, false, word]);
  }
  box.remove();
});

it("takes no key while a dialog, a menu or a name field has the keyboard", async () => {
  const { server } = await arranged([[1]]);
  after("?");
  const dialog = $("dialog");
  expect([prefix({}, dialog), press("%", {}, dialog), press("N", { code: "KeyN", shiftKey: true, altKey: true }, dialog)]).toEqual([
    false, false, false,
  ]);
  press("Escape", {}, dialog);
  expect($("dialog")).toBeNull();
  after(",");
  const name = $<HTMLInputElement>(".rename");
  expect(document.activeElement).toBe(name);
  expect(press("%", {}, name)).toBe(false);
  expect([server.all("create"), inputs(server)]).toEqual([[], []]);
});

it("repeats the arrows without the prefix for half a second", async () => {
  const { workspace } = await arranged([[1, 2, 3]]);
  const at = () => workspace.arrangement.focused.value;
  prefix();
  press("ArrowRight", { at: 1000 });
  expect(at()).toBe(2);
  expect([press("ArrowRight", { at: 1400 }), at()]).toEqual([true, 3]);
  // Round the end, and each one gives another half second.
  expect([press("ArrowRight", { at: 1800 }), at()]).toEqual([true, 1]);
  expect([press("ArrowRight", { at: 2400 }), at()]).toEqual([false, 1]);
  // Held down, it repeats in that time, and after it nothing gets through.
  prefix();
  press("ArrowRight", { at: 3000, code: "ArrowRight" });
  const held = (when: number) => press("ArrowRight", { at: when, code: "ArrowRight", repeat: true });
  expect([held(3400), at(), held(4000), at()]).toEqual([true, 3, true, 3]);
});

it("swallows the repeats of a key it took until the key is let go", async () => {
  const { server } = await arranged([[1]]);
  const up = (code: string) => act(() => void dispatchEvent(new KeyboardEvent("keyup", { key: code, code })));
  const held = (key: string, code = key, target?: Element) => press(key, { code, repeat: true }, target);
  // The key after the prefix.
  prefix();
  press("z", { code: "KeyZ" });
  expect([held("z", "KeyZ"), held("z", "KeyZ")]).toEqual([true, true]);
  up("KeyZ");
  expect(held("z", "KeyZ")).toBe(false);
  // Return, which ends the Move mode.
  act(() => commands.movePane.run(1));
  expect(ui.moving.value).toBeDefined();
  press("Enter", { code: "Enter" });
  expect([ui.moving.value, held("Enter")]).toEqual([undefined, true]);
  // Escape from the key list, and Return from a name field.
  after("?");
  press("Escape", { code: "Escape" }, $("dialog"));
  expect([$("dialog"), held("Escape")]).toEqual([null, true]);
  after(",");
  const name = $(".rename");
  press("Backspace", { code: "Backspace" }, name);
  // Held in the field, it goes on working there.
  expect(held("Backspace", "Backspace", name)).toBe(false);
  press("Enter", { code: "Enter" }, name);
  expect([$(".rename"), held("Enter")]).toEqual([null, true]);
  // Nothing is held after the window was left.
  act(() => void dispatchEvent(new Event("blur")));
  expect(held("Enter")).toBe(false);
  expect(inputs(server)).toEqual([]);
});

it("swallows the repeats of a key once the keyboard is somewhere else, wherever that is", async () => {
  const { workspace } = await arranged([[1, 2]]);
  const [here, there] = [1, 2].map(() => document.body.appendChild(document.createElement("textarea"))) as unknown as [Element, Element];
  const down = (target: Element, key = "Enter") => press(key, { code: key }, target);
  const held = (target: Element, key = "Enter") => press(key, { code: key, repeat: true }, target);
  // Held where it was pressed, it goes on.
  down(here, "j");
  expect(held(here, "j")).toBe(false);
  // Return on a row or in a field, after which the keyboard is elsewhere.
  down(rows()[0]!);
  expect([held(there), held(there), held(rows()[0]!)]).toEqual([true, true, true]);
  act(() => void dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter" })));
  expect(held(there)).toBe(false);
  // The same element, but another pane's keyboard.
  down(here);
  act(() => workspace.arrangement.focus(2));
  expect(held(here)).toBe(true);
  // Pressed afresh, it is as new.
  down(here);
  expect(held(here)).toBe(false);
  here.remove();
  there.remove();
});

it("resizes for as long as an arrow is held, however long it took to repeat", async () => {
  await arranged([[1, 2]]);
  sized();
  const width = () => parseFloat($(".slot:not([hidden])").style.width);
  const held = (at: number) => press("ArrowRight", { code: "ArrowRight", at, repeat: true });
  prefix();
  press("ArrowRight", { code: "ArrowRight", ctrlKey: true, at: 1000 });
  const widths = [width()];
  for (const at of [1600, 1630, 5000]) {
    expect(held(at)).toBe(true);
    widths.push(width());
  }
  expect(widths).toEqual([...new Set(widths)].sort((a, b) => a - b));
  expect(widths).toHaveLength(4);
  act(() => void dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", code: "ArrowRight" })));
  expect([held(9000), width()]).toEqual([false, widths[3]]);
});

it("goes on with held arrows, Tab and the like through a list or a menu, and with nothing else", async () => {
  await arranged([[1]], [[2]]);
  const held = (target: Element, key: string) => press(key, { code: key, repeat: true }, target);
  const walk = (from: Element, to: Element, key: string) => {
    press(key, { code: key }, from);
    return held(to, key);
  };
  const items = () => [...document.querySelectorAll("[role=menuitem]")];
  const [first, second] = rows() as unknown as [Element, Element];
  for (const key of ["ArrowDown", "ArrowUp", "Tab", "PageDown", "PageUp", "Home", "End"]) {
    expect([key, walk(first, second, key)]).toEqual([key, false]);
  }
  for (const key of ["Enter", " ", "Escape", "j"]) expect([key, walk(first, second, key)]).toEqual([key, true]);
  after(">");
  expect(walk(items()[0]!, items()[1]!, "ArrowDown")).toBe(false);
  expect(walk(items()[0]!, items()[1]!, "Enter")).toBe(true);
  // Out of the list, into what is typed in.
  const box = document.body.appendChild(document.createElement("textarea"));
  expect([walk(items()[0]!, box, "ArrowDown"), walk(first, box, "Tab"), walk(box, first, "ArrowDown")]).toEqual([true, true, true]);
  box.remove();
});

it("closes a pane as the host says: an idle shell ends and its neighbour gets the keyboard", async () => {
  const { server, workspace, answer, event, views } = await arranged([[1, 2]], [[5]]);
  const { arrangement } = workspace;
  after("x");
  expect(server.all("close").map((c) => c.pane)).toEqual([1]);
  // The keyboard was elsewhere, as after a click on the header: closing still moves it on.
  views[0]!.keyboard = false;
  views[1]!.log.length = 0;
  event(1, { case: "exited", value: 0 });
  await answer("close", { case: "closeReply", value: { result: 1 } });
  expect([arrangement.focused.value, views[1]!.log.includes("focus")]).toEqual([2, true]);
});

it.each([
  ["kept in a session of its own, which is not followed", [[[1, 2]], [[5]]], 7, [1], 2],
  ["kept where it is, whose session then leaves the window", [[[1]], [[5]]], 1, [5], 5],
] as const)("closes a running program: %s", async (_, sessions, to, shownNow, now) => {
  const { workspace, answer, event } = await arranged(...(sessions as unknown as number[][][]));
  const { arrangement } = workspace;
  after("x");
  if (to !== 1) {
    event(0, { case: "session", value: { session: 1, tabs: [{ tab: 1, root: leaf(2) }] } });
    event(0, { case: "session", value: { session: 7, tabs: [{ tab: 7, root: leaf(1) }] } });
  }
  await answer("close", { case: "closeReply", value: { result: 2, session: to } });
  expect([arrangement.shown.value.map((s) => s.session), arrangement.focused.value]).toEqual([shownNow, now]);
  // Not ended, it is listed still.
  expect(rows()).toHaveLength(to === 1 ? 2 : 3);
});

it("says in words what the host would not do, and leaves the layout", async () => {
  const { workspace, answer, link } = await arranged([[1, 2]]);
  after("x");
  await answer("close", { case: "error", value: { code: "busy", message: "the server is busy" } });
  expect(link.error.value).toBe("Couldn't close the pane.");
  after("x");
  await answer("close", { case: "error", value: { code: "no_such_pane", message: "pane 1" } });
  expect(link.error.value).toBe("That pane has closed.");
  expect(workspace.arrangement.shown.value.map((s) => panesOf(s.root))).toEqual([[1, 2]]);
});

it("offers in a pane's header what works: nothing to split or close below version 3", async () => {
  const labels = () => [...focused().querySelectorAll("header button")].map((b) => b.getAttribute("aria-label"));
  const { draw, stream } = fake(pane(1));
  draw();
  await vi.waitFor(() => expect(stream()).toBeDefined());
  // A window of its own asks nothing of the host.
  expect(labels()).toEqual(["Open in its own window"]);
  expect([after("%"), after("z"), after("?")]).toEqual([true, true, true]);
  expect($("dialog h1").textContent).toBe("Keyboard shortcuts");
  act(() => render(null, document.body));

  const { server } = await arranged([[1, 2]]);
  expect(labels()).toEqual(["Split right", "Split down", "Open in its own window", "Close pane"]);
  expect(focused().querySelector("header button")!.getAttribute("title")).toBe("Split right (Ctrl+Shift+D)");
  act(() => focused().querySelector<HTMLButtonElement>("header button[aria-label='Close pane']")!.click());
  expect(server.all("close").map((c) => c.pane)).toEqual([1]);
});

it("zooms, says so in the header, and moving away ends it", async () => {
  const { workspace } = await arranged([[1, 2]]);
  after("z");
  expect([focused().querySelector(".zoomed")?.textContent, document.querySelectorAll(".slot:not([hidden])").length]).toEqual(["Zoomed", 1]);
  after("o");
  expect([workspace.arrangement.zoomed.value, workspace.arrangement.focused.value, document.querySelector(".zoomed")]).toEqual([0, 2, null]);
});

/** happy-dom lays nothing out: the panes' area is 1000 by 500. */
const sized = () => {
  vi.spyOn($(".panes"), "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1000, height: 500 } as DOMRect);
};
const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
const pointer = (type: string, x: number, y = 100, target: Element | Window = window, buttons = type === "pointerup" ? 0 : 1) =>
  act(() => void target.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, cancelable: true })));
const weights = (server: ReturnType<typeof connection>) => server.all("setWeights").map((w) => [...w.weights]);

it("resizes by a gap: drawn at once, sent once a frame, and the last always", async () => {
  const { server } = await arranged([[1, 2]]);
  sized();
  const gap = $(".gap");
  const widths = () => [...document.querySelectorAll<HTMLElement>(".slot:not([hidden])")].map((s) => s.style.width);
  pointer("pointerdown", 500, 100, gap);
  pointer("pointermove", 550);
  pointer("pointermove", 600);
  expect([widths(), weights(server)]).toEqual([["60%", "40%"], []]);
  await frame();
  expect(weights(server)).toEqual([[6000, 4000]]);
  // The same again says nothing.
  pointer("pointermove", 600);
  await frame();
  expect(weights(server)).toHaveLength(1);
  // Never under 88 px of the 1000, and the last goes out without a frame.
  pointer("pointermove", 2000);
  pointer("pointerup", 2000);
  expect(weights(server).at(-1)).toEqual([9120, 880]);
});

it("keeps the pointer through a drag, and ends one whose button was let go unheard", async () => {
  const { server } = await arranged([[1, 2]]);
  sized();
  const captured: Element[] = [];
  const capture = HTMLElement.prototype.setPointerCapture;
  HTMLElement.prototype.setPointerCapture = function () {
    captured.push(this);
  };
  const gap = $(".gap");
  pointer("pointerdown", 500, 100, gap);
  pointer("pointermove", 600, 100, window, 0);
  pointer("pointermove", 700);
  await frame();
  expect(weights(server)).toEqual([]);
  const header = focused().querySelector("header")!;
  pointer("pointerdown", 10, 10, header);
  pointer("pointermove", 60);
  expect(ui.drag.value).toBeDefined();
  pointer("pointermove", 70, 100, window, 0);
  expect(ui.drag.value).toBeUndefined();
  pointer("pointerup", 80);
  expect([captured, server.all("place")]).toEqual([[gap, header], []]);
  HTMLElement.prototype.setPointerCapture = capture;
});

it("cancels a gap drag with Escape, which reaches nothing else", async () => {
  const { server } = await arranged([[1, 2]]);
  sized();
  pointer("pointerdown", 500, 100, $(".gap"));
  pointer("pointermove", 700);
  await frame();
  expect(press("Escape", { code: "Escape" })).toBe(true);
  pointer("pointermove", 800);
  await frame();
  expect(weights(server)).toEqual([[7000, 3000], [5000, 5000]]);
});

it("ends a gap drag when another client changes that split", async () => {
  const { server, event } = await arranged([[1, 2]]);
  sized();
  pointer("pointerdown", 500, 100, $(".gap"));
  pointer("pointermove", 600);
  await frame();
  const split = { weight: 1, kind: { case: "split", value: { split: 9, children: [leaf(1, 2000), leaf(2, 8000)] } } };
  event(0, { case: "session", value: { session: 1, tabs: [{ tab: 1, root: split }] } });
  pointer("pointermove", 800);
  await frame();
  expect(weights(server)).toEqual([[6000, 4000]]);
  expect([...document.querySelectorAll<HTMLElement>(".slot:not([hidden])")].map((s) => s.style.width)).toEqual(["20%", "80%"]);
});

it("resizes by the arrows on a focused gap, and evens it by a double click", async () => {
  const { server } = await arranged([[1, 2]]);
  sized();
  press("ArrowLeft", {}, $(".gap"));
  // The gap's own key is not kept from it.
  await frame();
  expect(weights(server)).toEqual([[4800, 5200]]);
  act(() => void $(".gap").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await frame();
  expect(weights(server).at(-1)).toEqual([5000, 5000]);
});

it("drags a pane by its header to a side of another, which Escape cancels", async () => {
  const { server, views } = await arranged([[1, 2]]);
  const [one, two] = [...document.querySelectorAll<HTMLElement>(".pane")];
  document.elementFromPoint = () => two!;
  vi.spyOn(two!, "getBoundingClientRect").mockReturnValue({ left: 500, top: 0, width: 500, height: 500 } as DOMRect);
  pointer("pointerdown", 100, 10, one!.querySelector("header")!);
  pointer("pointermove", 750, 450);
  expect(two!.dataset.drop).toBe("down");
  expect(press("Escape")).toBe(true);
  expect(two!.dataset.drop).toBeUndefined();
  pointer("pointerup", 750, 450);
  expect(server.all("place")).toEqual([]);

  pointer("pointerdown", 100, 10, one!.querySelector("header")!);
  pointer("pointermove", 520, 250);
  pointer("pointerup", 520, 250);
  expect(server.all("place").map((p) => p.target?.to)).toEqual([
    expect.objectContaining({ case: "beside", value: expect.objectContaining({ pane: 2, down: false, before: true }) }),
  ]);
  expect(views).toHaveLength(2);
});

it("moves a pane in the Move mode: drawn at once, sent on Return, forgotten on Escape", async () => {
  const { server, answer } = await arranged([[1, 2]]);
  const lefts = () => [...document.querySelectorAll<HTMLElement>(".slot:not([hidden])")].map((s) => [s.style.left, s.style.top]);
  const start = async () => {
    after(">");
    act(() => menu("Arrange").click());
    act(() => menu("Move pane…").click());
  };
  const menu = (name: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent!.startsWith(name))!;
  await start();
  expect(mode()).toBe("Move: arrows, Return keeps, Esc cancels");
  expect(press("ArrowRight")).toBe(true);
  expect(lefts()).toEqual([["50%", "0%"], ["0%", "0%"]]);
  // Nothing typed in the mode goes on, nor the prefix.
  expect([press("q"), prefix(), press("%")]).toEqual([true, true, true]);
  press("Escape");
  expect([lefts(), mode(), server.all("place")]).toEqual([[["0%", "0%"], ["50%", "0%"]], "", []]);

  await start();
  press("ArrowDown");
  expect(lefts()).toEqual([["0%", "50%"], ["0%", "0%"]]);
  press("Enter");
  await answer("place", { case: "done", value: {} });
  expect(server.all("place").map((p) => p.target?.to)).toEqual([
    expect.objectContaining({ case: "beside", value: expect.objectContaining({ pane: 2, down: true, before: false }) }),
  ]);
  expect(inputs(server)).toEqual([]);
});

it("ends a session as the host says: at once if nothing is busy, else naming what runs and by force", async () => {
  const { server, event, answer } = await arranged([[1]]);
  const end = () => {
    after(">");
    for (const name of ["Sessions", "End session"]) {
      act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent!.startsWith(name))!.click());
    }
  };
  const asked = () => server.all("endSession").map((r) => [r.session, r.force]);
  const busy = (panes: number[]) => answer("endSession", { case: "endSessionReply", value: { busy: panes } });
  // What the page knows of the program does not decide: the host does.
  event(1, { case: "status", value: { program: "htop" } });
  end();
  expect([asked(), $("dialog")]).toEqual([[[1, false]], null]);
  await busy([]);
  expect($("dialog")).toBeNull();
  end();
  await busy([1]);
  expect($("dialog p").textContent).toBe("End htop? Still running: htop.");
  press("Escape", {}, $("dialog"));
  act(() => void $("dialog")?.dispatchEvent(new Event("close")));
  expect(asked()).toEqual([[1, false], [1, false]]);
  end();
  await busy([1]);
  act(() => $<HTMLButtonElement>("dialog .primary").click());
  expect([$("dialog"), asked().at(-1), server.all("kill")]).toEqual([null, [1, true], []]);
  // A shell in front: a job stopped behind it, or a command just begun.
  event(1, { case: "status", value: { program: "bash" } });
  end();
  await busy([1]);
  expect($("dialog p").textContent).toMatch(/^End .+\? Something in it is still running or paused\.$/);
});

it("asks the host to swap a pane with the one before or after it, round the tab", async () => {
  const { server, answer } = await arranged([[1, 2, 3]]);
  const asked = () => server.all("swap").map((r) => [r.pane, r.with]);
  after("{");
  await answer("swap", { case: "done", value: {} });
  after("}");
  expect([asked(), server.all("place"), server.all("setWeights"), focused().dataset.pane]).toEqual([[[1, 3], [1, 2]], [], [], "1"]);
});

it("lets go of a name being changed when another client takes its pane away", async () => {
  const errors = vi.spyOn(console, "error");
  const heard: unknown[] = [];
  const hear = (event: ErrorEvent) => heard.push(event.error);
  addEventListener("error", hear);
  const { event, workspace } = await arranged([[1], [2]]);
  after(",");
  expect(document.activeElement).toBe($(".rename"));
  // As a browser does, and happy-dom does not: a focused element blurs as it goes.
  const input = $(".rename");
  const bars = $(".bars");
  const remove = bars.remove.bind(bars);
  bars.remove = () => (input.dispatchEvent(new FocusEvent("blur")), remove());
  event(0, { case: "session", value: { session: 1, tabs: [{ tab: 2, root: leaf(2) }] } });
  event(1, { case: "exited", value: 0 });
  expect([$(".rename"), heard, errors.mock.calls, workspace.arrangement.focused.value]).toEqual([null, [], [], 2]);
  removeEventListener("error", hear);
});

it("keeps the keyboard in sight when the only session leaves the window", async () => {
  await arranged([[1]]);
  after("d");
  expect(document.activeElement).toBe(rows()[0]);
});

it("goes to the New session button when the last pane closes, where Ctrl+B c makes a session", async () => {
  const { server, event } = await arranged([[1]]);
  event(0, { case: "sessionClosed", value: 1 });
  event(1, { case: "exited", value: 0 });
  expect([rows().length, document.activeElement?.getAttribute("aria-label")]).toEqual([0, "New session"]);
  after("c");
  expect(server.all("create").map((c) => c.target)).toEqual([undefined]);
});

/** An `arranged` page, and what is typed at its terminals and sent to its panes. */
async function typedInto(...sessions: number[][][]) {
  const made = await arranged(...sessions);
  const { server, events, views, answer, event } = made;
  const type = (view: number, text: string) => act(() => events[view]!.input(new TextEncoder().encode(text)));
  const sent = () => server.sent.flatMap((m) => ("input" in m ? [[m.pane, m.input]] : []));
  /** The host has made pane 2 beside pane 1, and its terminal is attached. */
  const splits = async () => {
    if (!made.workspace.model.panes.value.has(2)) event(2, { case: "created", value: pane(2, idle as never) });
    event(0, { case: "session", value: { session: 1, tabs: [{ tab: 1, root: row(1, 2) }] } });
    await answer("create", { case: "createReply", value: { pane: 2 } });
    await vi.waitFor(() => expect(views).toHaveLength(2));
    await vi.waitFor(() => expect(server.all("attach").map((a) => a.pane)).toContain(2));
    act(() => server.say({ case: "attached", value: { pane: 2, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  };
  return { ...made, type, sent, splits };
}

it("holds what is typed after a split for the new pane, in order", async () => {
  const { type, sent, splits } = await typedInto([[1]]);
  after("%");
  type(0, "l");
  expect(sent()).toEqual([]);
  await splits();
  type(1, "s");
  expect(sent()).toEqual([[2, "l"], [2, "s"]]);
});

it("gives held typing back to the old pane if the split is refused", async () => {
  const { type, sent, answer } = await typedInto([[1]]);
  after("%");
  type(0, "ls");
  await answer("create", { case: "error", value: { code: "spawn_failed", message: "no" } });
  expect(sent()).toEqual([[1, "ls"]]);
  type(0, "x");
  expect(sent().at(-1)).toEqual([1, "x"]);
});

it("holds for the neighbour what is typed after a close", async () => {
  const { type, sent, answer, event, server } = await typedInto([[1, 2]]);
  act(() => server.say({ case: "attached", value: { pane: 2, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  after("x");
  type(0, "ls");
  await answer("close", { case: "closeReply", value: { result: 1 } });
  expect(sent()).toEqual([]);
  event(1, { case: "exited", value: 0 });
  expect(sent()).toEqual([[2, "ls"]]);
});

it.each([
  ["the pane it would go to asks for one", 2, "Not sent, as this pane asks for a password."],
  ["the pane it was typed at asked for one", 1, "Not sent, as a password was being asked for."],
])("drops held typing when %s, and says so there", async (_, asking, said) => {
  const { type, sent, splits, event } = await typedInto([[1]]);
  if (asking === 1) event(1, { case: "asksSecret", value: true });
  after("%");
  type(0, "hunter2\r");
  if (asking === 2) {
    event(2, { case: "created", value: pane(2, idle as never) });
    event(2, { case: "asksSecret", value: true });
  }
  await splits();
  expect([sent(), focused().dataset.pane, mode()]).toEqual([[], "2", said]);
});

it("holds what is typed after Close tab until the keyboard is outside what closes", async () => {
  const { type, sent, answer, event, server, views, events } = await typedInto([[1, 2], [5]]);
  after("&");
  expect(server.all("close").map((c) => c.pane)).toEqual([1, 2]);
  type(0, "l");
  await answer("close", { case: "closeReply", value: { result: 1 } }, 0);
  await answer("close", { case: "closeReply", value: { result: 1 } }, 1);
  event(1, { case: "exited", value: 0 });
  // The keyboard passes by a pane that is closing too.
  type(1, "s");
  expect(sent()).toEqual([]);
  event(2, { case: "exited", value: 0 });
  await vi.waitFor(() => expect(server.all("attach").map((a) => a.pane)).toContain(5));
  act(() => server.say({ case: "attached", value: { pane: 5, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  type(events.length - 1, "\r");
  expect([sent(), views.length]).toEqual([[[5, "l"], [5, "s"], [5, "\r"]], 3]);
});

it("holds on past a pane that a later close is ending too", async () => {
  const { type, sent, answer, event } = await typedInto([[1, 2, 3]]);
  after("x");
  after("&");
  await answer("close", { case: "closeReply", value: { result: 1 } }, 0);
  await answer("close", { case: "closeReply", value: { result: 1 } }, 1);
  await answer("close", { case: "closeReply", value: { result: 1 } }, 2);
  type(0, "ls");
  event(1, { case: "exited", value: 0 });
  type(1, "\r");
  expect(sent()).toEqual([]);
});

it("ignores a second close of a pane that is closing", async () => {
  const { server, answer } = await typedInto([[1, 2]]);
  after("x");
  after("x");
  expect(server.all("close").map((c) => c.pane)).toEqual([1]);
  // Refused, it is not closing any more.
  await answer("close", { case: "error", value: { code: "busy", message: "busy" } });
  after("x");
  expect(server.all("close").map((c) => c.pane)).toEqual([1, 1]);
});

it("never holds what the terminal reports, which is its own pane's", async () => {
  const { type, sent, events } = await typedInto([[1]]);
  after("%");
  type(0, "l");
  act(() => events[0]!.report(new TextEncoder().encode("\x1b[<35;3;4M")));
  expect(sent()).toEqual([[1, "\x1b[<35;3;4M"]]);
});

it("drops all that is held once it passes 64 KiB, and says so where the keyboard goes", async () => {
  const { type, sent, splits } = await typedInto([[1]]);
  after("%");
  type(0, "rm ");
  type(0, "a".repeat(65536));
  type(0, "\r");
  await splits();
  expect([sent(), focused().dataset.pane, mode()]).toEqual([[], "2", "Too much to hold: nothing you typed or pasted was sent."]);
  type(1, "x");
  expect(sent()).toEqual([[2, "x"]]);
});

it.each([
  ["before the host has answered", false],
  ["before the pane is gone", true],
])("drops what a close holds when the person moves the keyboard %s", async (_, answered) => {
  const { type, sent, answer, event } = await typedInto([[1, 2, 3]]);
  const reply = () => answer("close", { case: "closeReply", value: { result: 1 } });
  after("x");
  type(0, "ls");
  if (answered) await reply();
  after("o");
  const to = focused().dataset.pane;
  expect([mode(), to]).toEqual(["What you typed was not sent.", "2"]);
  if (!answered) await reply();
  event(1, { case: "exited", value: 0 });
  expect(sent()).toEqual([]);
});

it("passes on what a close holds when the host keeps the pane and its session leaves the window", async () => {
  const { type, sent, answer, server } = await typedInto([[1]], [[5]]);
  after("x");
  type(0, "ls");
  await answer("close", { case: "closeReply", value: { result: 2, session: 1 } });
  await vi.waitFor(() => expect(server.all("attach").map((a) => a.pane)).toContain(5));
  act(() => server.say({ case: "attached", value: { pane: 5, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  expect(sent()).toEqual([[5, "ls"]]);
});

it("drops held typing with the connection, and says so", async () => {
  const { type, sent, link } = await typedInto([[1]]);
  after("%");
  type(0, "b");
  act(() => void (link.client.value = undefined));
  expect([sent(), mode()]).toEqual([[], "What you typed was not sent."]);
});

it("takes back after 8 s what was said in a pane's header", async () => {
  const { type, link } = await typedInto([[1]]);
  after("%");
  type(0, "b");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  act(() => void (link.client.value = undefined));
  await act(async () => void (await vi.advanceTimersByTimeAsync(7_999)));
  expect(mode()).toBe("What you typed was not sent.");
  await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
  expect(mode()).toBe("");
  vi.useRealTimers();
});

it("takes back after 8 s what an empty window says of typing", async () => {
  const { type, link, answer, event } = await typedInto([[1]]);
  after("x");
  type(0, "ls");
  await answer("close", { case: "closeReply", value: { result: 1 } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  event(1, { case: "exited", value: 0 });
  expect(link.error.value).toBe("What you typed was not sent.");
  await act(async () => void (await vi.advanceTimersByTimeAsync(8_000)));
  expect(link.error.value).toBe("");
  vi.useRealTimers();
});

it("asks nothing before ending an idle session from its row", async () => {
  const { server } = await arranged([[1]]);
  press("F10", { shiftKey: true }, rows()[0]!);
  act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "End session")!.click());
  expect([$("dialog"), server.all("endSession").map((r) => r.force), server.all("kill")]).toEqual([null, [false], []]);
});

it("lists the pane menu's Move, and below version 3 only what works there", async () => {
  await arranged([[1, 2]]);
  after("?");
  expect($("dialog").textContent).toContain("Move pane…Ctrl+B >, Arrange");
  act(() => render(null, document.body));
  const old = fake(pane(1));
  old.draw();
  act(() => commands.keys.run());
  expect([/Split|Resize|Close pane|Move pane/.test($("dialog").textContent!), $("dialog").textContent!.includes("New session")]).toEqual([false, true]);
});

it("pastes into a password field that has the keyboard, and never into its program", async () => {
  const { server, views } = await arranged([[1]]);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: vi.fn().mockResolvedValue("hunter2\n") } });
  act(() => server.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 80, rows: 24 } }));
  await act(async () => commands.password.run());
  await vi.waitFor(() => expect(password()).not.toBeNull());
  password().focus();
  press("b", { ctrlKey: true, code: "KeyB" }, password());
  press("]", {}, password());
  await vi.waitFor(() => expect(password().value).toBe("hunter2"));
  // Nor is the prefix twice the program's while the keyboard is in the field.
  press("b", { ctrlKey: true, code: "KeyB" }, password());
  press("b", { ctrlKey: true, code: "KeyB" }, password());
  expect([views[0]!.log.filter((line) => line.startsWith("paste")), inputs(server)]).toEqual([[], []]);
  vi.unstubAllGlobals();
});

it("says once in the header that the browser will not paste", async () => {
  const { views } = await arranged([[1, 2]]);
  const readText = vi.fn().mockResolvedValueOnce("ls").mockRejectedValue(new Error("no"));
  vi.stubGlobal("navigator", { ...navigator, clipboard: { readText } });
  after("]");
  await vi.waitFor(() => expect(views[0]!.log).toContain("paste ls"));
  after("]");
  await vi.waitFor(() => expect(mode()).toBe("The browser refused to paste."));
  after("o");
  expect(mode()).toBe("");
  vi.unstubAllGlobals();
});
