// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Attached_Mode, type PaneInfo } from "../gen/foo_pb.ts";
import type { Link, LinkState } from "../link/link.ts";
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
  expect($(".row .folder").textContent).toBe(HOSTILE);
  expect(document.title).toBe(`${HOSTILE} · atlas`);
});

it("shows a row for each session, and the shown one's pane", () => {
  const { draw, workspace } = fake(pane(1, { title: "ann@atlas: ~/api" }), pane(2, { name: "htop", asksSecret: true }));
  draw();
  expect(rows().map((r) => r.textContent)).toEqual(["shell~/api", "htop~/apineeds you"]);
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
  key($(".host button"), { key: "ContextMenu" });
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
  expect(names().map((b) => [b.textContent, b.getAttribute("aria-current")])).toEqual([["shell", "true"], ["logs", null]]);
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
