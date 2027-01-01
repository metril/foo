// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Attached_Mode, type PaneInfo } from "../gen/foo_pb.ts";
import type { Link, LinkState } from "../link/link.ts";
import type { FooClient } from "../wire/client.ts";
import type { PaneStream } from "../pane.ts";
import { Sessions } from "../sessions.ts";
import type { ViewEvents } from "../term/view.ts";
import { connection, FakeView } from "../testing.ts";
import { App } from "./App.tsx";

const HOSTILE = '<img src=x onerror="alert(1)">';
const pane = (id: number, more: Partial<PaneInfo> = {}) =>
  ({ pane: id, name: "shell", title: "", cwd: "/home/ann/api", asksSecret: false, ...more }) as PaneInfo;

function fake(...panes: PaneInfo[]) {
  const link = {
    state: signal<LinkState>("online"),
    serverUp: signal(true),
    host: signal({ name: "atlas", user: "ann" }),
    error: signal(""),
    outdated: signal(false),
    logout: vi.fn(),
  };
  const sessions = {
    list: signal(panes),
    shown: signal(panes[0]?.pane ?? 0),
    gone: signal<PaneInfo | undefined>(undefined),
    keyboard: true,
    show: vi.fn(),
    create: vi.fn(),
    end: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
  };
  const views: FakeView[] = [];
  const events: ViewEvents[] = [];
  const terminals = {
    createView: (_: HTMLElement, on: ViewEvents) => (events.push(on), views.push(new FakeView()), views.at(-1)!),
    loadFont: () => Promise.resolve(),
  };
  const draw = () =>
    act(() => render(<App link={link as unknown as Link} sessions={sessions as unknown as Sessions} terminals={terminals} />, document.body));
  return { link, sessions, views, events, draw };
}
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".row")];
const key = (target: Element, init: KeyboardEventInit) =>
  act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));

beforeEach(() => {
  // happy-dom draws no dialogs.
  HTMLDialogElement.prototype.showModal ??= function () {};
});
afterEach(() => act(() => render(null, document.body)));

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
  expect($(".pane h2").textContent).toBe(HOSTILE);
  expect($(".row .folder").textContent).toBe(HOSTILE);
  expect(document.title).toBe(`${HOSTILE} · atlas`);
});

it("shows a row for each session, and the shown one's pane", () => {
  const { draw, sessions } = fake(pane(1, { title: "ann@atlas: ~/api" }), pane(2, { name: "htop", asksSecret: true }));
  draw();
  expect(rows().map((r) => r.textContent)).toEqual(["shell~/api", "htop~/apineeds you"]);
  expect(rows().map((r) => r.querySelector("svg")!.getAttribute("data-icon"))).toEqual(["shell", "monitor"]);
  expect(rows().map((r) => r.getAttribute("aria-current"))).toEqual(["true", null]);
  expect($(".pane header").textContent).toBe("atlasshell~/api");
  act(() => rows()[1]!.click());
  expect(sessions.show).toHaveBeenCalledWith(2);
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
  const { draw, sessions } = fake(pane(1));
  draw();
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true });
  expect(sessions.create).toHaveBeenCalledOnce();
  key(document.body, { code: "KeyS", altKey: true, shiftKey: true });
  expect(document.activeElement).toBe(rows()[0]);
});

it("ends a session from the row's menu, asking first", () => {
  const { draw, sessions } = fake(pane(1, { name: "build" }));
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
  expect(sessions.end).not.toHaveBeenCalled();
  act(() => $<HTMLButtonElement>("dialog .primary").click());
  expect(sessions.end).toHaveBeenCalledWith(1);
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
  const { draw, sessions } = fake(pane(1));
  draw();
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true });
  key(document.body, { code: "KeyN", altKey: true, shiftKey: true, repeat: true });
  expect(sessions.create).toHaveBeenCalledOnce();
});

it("puts the focus on a neighbouring row after ending a session", () => {
  const { draw, sessions } = fake(pane(1), pane(2), pane(3));
  draw();
  const end = (row: number) => {
    rows()[row]!.focus();
    key(rows()[row]!, { key: "F10", shiftKey: true });
    act(() => $<HTMLButtonElement>('[role="menuitem"]').click());
    act(() => $<HTMLButtonElement>("dialog .primary").click());
  };
  end(1);
  expect(document.activeElement).toBe(rows()[2]);
  act(() => void (sessions.list.value = [pane(1), pane(3)]));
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
  const { draw, sessions } = fake(pane(1, { canCheckSecret: true }));
  draw();
  await vi.waitFor(() => expect(sessions.open).toHaveBeenCalled());
  const stream = sessions.open.mock.calls[0]![0] as PaneStream;
  act(() => void (stream.state.value = "live"));
  act(() => void (sessions.list.value = [pane(1, { canCheckSecret: true, asksSecret: true })]));
  expect($(".ask .who input")).toHaveProperty("value", "ann@atlas");
  key($("#secret-password"), { key: "Escape" });
  expect($(".ask")).toBeNull();
  act(() => void (sessions.list.value = [pane(1, { canCheckSecret: true })]));
  key(document.body, { code: "KeyP", altKey: true, shiftKey: true });
  expect($(".ask").textContent).toContain("Foo can't check this prompt.");
});

it("keeps an ended session's pane while its field holds typing", async () => {
  const { draw, sessions } = fake(pane(1), pane(2));
  draw();
  act(() => {
    sessions.gone.value = pane(1, { name: "done" });
    sessions.list.value = [pane(2)];
  });
  expect($(".pane h2").textContent).toBe("done");
});

/** The shown session, on screen, with its stream and what its terminal says. */
async function onScreen() {
  const all = fake(pane(1, { canCheckSecret: true }));
  all.draw();
  await vi.waitFor(() => expect(all.sessions.open).toHaveBeenCalled());
  const stream = all.sessions.open.mock.calls[0]![0] as PaneStream;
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
  key($("#secret-password"), { key: "Escape" });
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
  const { draw, sessions, views } = fake(pane(1));
  sessions.keyboard = false;
  draw();
  await vi.waitFor(() => expect(sessions.open).toHaveBeenCalled());
  expect(views[0]!.log).not.toContain("focus");
});

it("keeps a typed-into field when a new connection no longer lists its session", async () => {
  const sessions = new Sessions();
  const first = connection(sessions.events);
  const link = {
    client: signal<FooClient | undefined>(first.client),
    state: signal<LinkState>("online"),
    serverUp: signal(true),
    host: signal({ name: "atlas", user: "ann" }),
    error: signal(""),
    typing: signal(false),
    outdated: signal(false),
    startServer: vi.fn(),
    logout: vi.fn(),
  };
  const stop = sessions.follow(link);
  const views: FakeView[] = [];
  const terminals = { createView: () => (views.push(new FakeView()), views.at(-1)!), loadFont: () => Promise.resolve() };
  act(() => render(<App link={link as unknown as Link} sessions={sessions} terminals={terminals} />, document.body));
  const listed = (server: typeof first, ...panes: PaneInfo[]) =>
    act(() => server.say({ case: "listReply", value: { panes } }, server.all("list")[0]!.id));
  const more = { session: 0, tab: 0, canCheckSecret: true };
  listed(first, pane(1, { ...more, asksSecret: true }), pane(2, more));
  await vi.waitFor(() => expect(first.all("attach")).toHaveLength(1));
  first.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.SCREEN_TEXT, cols: 80, rows: 24 } }, first.all("attach")[0]!.id);
  first.snapshot(1, "");
  await vi.waitFor(() => expect($("#secret-password")).not.toBeNull());
  $<HTMLInputElement>("#secret-password").value = "half";
  act(() => first.say({ case: "event", value: { pane: 1, kind: { case: "asksSecret", value: false } } }));

  act(() => void (link.client.value = undefined));
  const next = connection(sessions.events);
  act(() => void (link.client.value = next.client));
  listed(next, pane(2, more));
  expect([sessions.shown.value, sessions.gone.value?.pane, views.length]).toEqual([1, 1, 1]);
  expect($(".ask [role=status]").textContent).toBe("The program stopped asking. Nothing was sent.");
  stop();
});
