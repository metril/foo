// @vitest-environment happy-dom
// The picker, the filter and Activity: what they list, and where the keyboard
// goes into them and out again.
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, ui } from "../commands.ts";
import { ListReplySchema, type PaneInfo } from "../gen/foo_pb.ts";
import type { Link, LinkState } from "../link/link.ts";
import { peek, prefs, setPrefs } from "../list.ts";
import type { FooClient } from "../wire/client.ts";
import { connection, FakeView } from "../testing.ts";
import { Workspace } from "../workspace.ts";
import { App } from "./App.tsx";

const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
const across = (ids: number[]) =>
  ids.length === 1 ? leaf(ids[0]!) : { weight: 1, kind: { case: "split" as const, value: { split: 900 + ids[0]!, children: ids.map(leaf) } } };
const info = (pane: number, program = "bash") => ({ pane, name: "shell", cwd: "/home/ann/api", title: "", status: { program } }) as unknown as PaneInfo;

let stops: (() => void)[] = [];

/** Sessions of one tab each, of the panes given. */
function page(sessions: number[][], names: Record<number, string> = {}, version = 3) {
  const workspace = new Workspace();
  const server = connection(workspace.events);
  server.client.version = version;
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
    startServer: () => {},
    logout: () => {},
  };
  stops.push(workspace.follow(link));
  const list = {
    panes: sessions.flat().map((id) => info(id)),
    sessions: sessions.map((p) => ({ session: p[0]!, name: names[p[0]!] ?? "", tabs: [{ tab: p[0]!, root: across(p) }] })),
    nowMs: 1_000_000n,
  };
  act(() => workspace.events.list!(create(ListReplySchema, list)));
  const terminals = { createView: () => new FakeView(), loadFont: () => Promise.resolve() };
  act(() => render(<App link={link as unknown as Link} workspace={workspace} terminals={terminals} />, document.body));
  const event = (pane: number, kind: object) => act(() => server.say({ case: "event", value: { pane, kind: kind as never } }));
  const status = (pane: number, more: object) => event(pane, { case: "status", value: { program: "bash", ...more } });
  const rang = (pane: number, atMs = 999_000n) => status(pane, { attention: { atMs } });
  const remove = (session: number) =>
    act(() => {
      for (const pane of sessions.find((p) => p[0] === session)!) server.say({ case: "event", value: { pane, kind: { case: "exited", value: 0 } as never } });
      server.say({ case: "event", value: { pane: 0, kind: { case: "sessionClosed", value: session } } });
    });
  return { workspace, link, server, event, status, rang, remove };
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const active = () => document.activeElement as HTMLElement;
const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => void active().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    input.value = value;
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
const run = (id: keyof typeof commands) => act(() => commands[id].run());
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve))));
const hitNames = () => all(".hit .name").map((el) => el.textContent);
const chosen = () => $('.hit[aria-selected="true"] .name').textContent;
const field = () => $<HTMLInputElement>(".picker input");
const names: Record<number, string> = { 1: "web", 2: "orders", 3: "docs" };
const three = [[1], [2], [3]];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
});
afterEach(() => {
  vi.useRealTimers();
  act(() => render(null, document.body));
  stops.splice(0).forEach((stop) => stop());
});

const focusedRow = () => {
  run("toList");
  return active().dataset.key;
};

it("opens the picker on the session used before, moves round, and gives the keyboard back", async () => {
  const { workspace } = page(three, names);
  expect(focusedRow()).toBe("s1");
  run("picker");
  expect([hitNames(), chosen(), active()]).toEqual([["orders", "docs", "web"], "orders", field()]);
  expect(field().getAttribute("aria-activedescendant")).toBe("hit-s2");
  press("ArrowUp");
  expect(chosen()).toBe("web");
  press("n", { ctrlKey: true });
  expect(chosen()).toBe("orders");
  press("Escape");
  await settle();
  expect([$("dialog"), active().dataset.key]).toEqual([null, "s1"]);
  run("picker");
  type(field(), "doc");
  expect(hitNames()).toEqual(["docs"]);
  press("Enter");
  await settle();
  expect([$("dialog"), workspace.arrangement.focused.value]).toEqual([null, 3]);
});

it("does not choose by the Return of a composition, nor say that nothing matches", () => {
  page(three, names);
  run("picker");
  type(field(), "zebra");
  expect([hitNames(), $(".hits").textContent, field().hasAttribute("aria-activedescendant")]).toEqual([[], "", false]);
  press("Enter");
  type(field(), "doc");
  press("Enter", { isComposing: true });
  press("Enter", { keyCode: 229 } as KeyboardEventInit);
  expect($("dialog")).toBeTruthy();
});

it("jumps by a number with Alt, and leaves a plain digit to be typed", async () => {
  const { workspace } = page(three, names);
  run("picker");
  press("2", { code: "Digit2" });
  expect($("dialog")).toBeTruthy();
  press("2", { code: "Digit2", altKey: true });
  await settle();
  expect(workspace.arrangement.focused.value).toBe(3);
});

it("keeps its order while states change, redraws only that row, and lets a row that is gone be", async () => {
  const { workspace, rang, remove } = page(three, names);
  run("picker");
  const before = hitNames();
  const drawn: unknown[] = [];
  const hooks = options as unknown as { __r?: (vnode: { type: { name?: string }; props: { of?: string } }) => void };
  const was = hooks.__r;
  hooks.__r = (vnode) => {
    was?.(vnode);
    if (vnode.type.name === "HitRow") drawn.push(vnode.props.of);
  };
  rang(3);
  expect([hitNames(), drawn]).toEqual([before, ["s3"]]);
  expect($("#hit-s3 .state").textContent).toBe("needs you");
  hooks.__r = was;
  press("ArrowDown");
  expect(chosen()).toBe("docs");
  remove(3);
  expect([hitNames(), chosen(), !!$("dialog")]).toEqual([["orders", "web"], "web", true]);
  expect(workspace.arrangement.focused.value).toBe(1);
});

it("marks nothing as seen by listing it", () => {
  const { workspace, rang } = page(three, names);
  rang(2);
  run("picker");
  run("activity");
  expect(workspace.seen.at(2)).toBeUndefined();
});

const filter = () => $<HTMLInputElement>(".filter input");
const rowNames = () => all(".sidebar .row .name").map((el) => el.textContent);

it("filters the list from a row by /, goes down into it, and Escape gives the row back", async () => {
  page(three, names);
  focusedRow();
  press("/");
  expect(active()).toBe(filter());
  type(filter(), "ord");
  expect(rowNames()).toEqual(["orders"]);
  press("ArrowDown");
  expect(active().dataset.key).toBe("s2");
  press("Escape");
  expect([filter(), rowNames()]).toEqual([null, ["web", "orders", "docs"]]);
  press("/");
  type(filter(), "zz");
  expect([rowNames(), $(".rows").textContent!.includes("No")]).toEqual([[], false]);
  press("Escape");
  await settle();
  expect(active().dataset.key).toBe("s2");
});

it("closes an empty filter at a press elsewhere, and keeps one with words", () => {
  page(three, names);
  run("filter");
  type(filter(), "web");
  const away = () => act(() => void $(".panes").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  away();
  expect(filter()).toBeTruthy();
  type(filter(), "");
  away();
  expect(filter()).toBeNull();
});

const acts = () => all(".act .name").map((el) => el.textContent);

it("lists in Activity what needs you, is working and is done, newest first, a password before all", async () => {
  const { status, rang, event } = page([[1], [2], [3], [4], [5]], { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five" });
  status(1, { program: "make", command: { number: 1, startedMs: 900_000n } });
  status(2, { program: "make", command: { number: 1, startedMs: 100_000n, endedMs: 400_000n, exit: 0 } });
  rang(3, 800_000n);
  rang(4, 900_000n);
  event(5, { case: "asksSecret", value: true });
  expect(document.title.startsWith("● ")).toBe(true);
  focusedRow();
  run("activity");
  expect(all(".acts h2").map((h) => h.textContent)).toEqual(["Needs you", "Working", "Done"]);
  expect(acts()).toEqual(["five", "four", "three", "one", "two"]);
  expect(all(".act .when").map((el) => el.textContent)).toEqual(["", "1m", "3m", "1m", "10m"]);
  expect($(".activity").getAttribute("aria-label")).toBe("Activity, 3 need you");
  expect(active()).toBe($(".act"));
  press("ArrowDown");
  press("Escape");
  await settle();
  expect([$(".activity"), active().dataset.key]).toEqual([null, "s1"]);
});

it("moves nothing in Activity while the keyboard is in it", async () => {
  const { rang } = page([...three, [4]], { ...names, 4: "logs" });
  rang(2, 500_000n);
  rang(3, 400_000n);
  run("activity");
  expect(acts()).toEqual(["orders", "docs"]);
  rang(3, 999_000n);
  rang(4, 999_500n);
  // Neither reordered nor put before what was there.
  expect(acts()).toEqual(["orders", "docs", "logs"]);
  // Left alone, it is put in order again.
  await act(async () => {
    active().blur();
    await Promise.resolve();
  });
  expect(acts()).toEqual(["logs", "docs", "orders"]);
});

it("goes to the next pane that needs you, and round", () => {
  const { workspace, event } = page(three, names);
  event(2, { case: "asksSecret", value: true });
  event(3, { case: "asksSecret", value: true });
  const went = () => {
    run("nextNeeds");
    return workspace.arrangement.focused.value;
  };
  expect([went(), went(), went()]).toEqual([2, 3, 2]);
});

it("has no filter on a bar, whose +n opens the picker of sessions", () => {
  act(() => setPrefs({ side: "top" }));
  page(three, names);
  expect(commands.filter.enabled()).toBe(false);
  run("pickSession");
  expect($("dialog").getAttribute("aria-label")).toBe("Go to a session");
  expect([peek.value, prefs.value.side, ui.dialog.value?.kind]).toEqual([false, "top", "picker"]);
});

it("does nothing harmful for a row chosen as it goes", async () => {
  const { workspace, server } = page(three, names);
  run("picker");
  // Gone in the model, and not yet drawn so.
  server.say({ case: "event", value: { pane: 2, kind: { case: "exited", value: 0 } as never } });
  server.say({ case: "event", value: { pane: 0, kind: { case: "sessionClosed", value: 2 } } });
  active().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  expect([!!$("dialog"), workspace.arrangement.focused.value, hitNames()]).toEqual([true, 1, ["docs", "web"]]);
});

it("keeps a timer for the ages only while Activity is open", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { rang } = page(three, names);
  rang(2);
  const before = vi.getTimerCount();
  run("activity");
  expect(vi.getTimerCount()).toBe(before + 1);
  run("activity");
  expect(vi.getTimerCount()).toBe(before);
});

it("draws one row of Activity for one event", () => {
  const { status, rang } = page(three, names);
  rang(2, 500_000n);
  rang(3, 400_000n);
  run("activity");
  const drawn: unknown[] = [];
  const hooks = options as unknown as { __r?: (vnode: { type: { name?: string }; props: { session?: number } }) => void };
  const was = hooks.__r;
  hooks.__r = (vnode) => {
    was?.(vnode);
    if (vnode.type.name === "ActRow") drawn.push(vnode.props.session);
  };
  status(3, { attention: { atMs: 400_000n, text: "Which one?" } });
  expect(drawn).toEqual([3]);
  hooks.__r = was;
});

it("shows a hidden list for the filter and for Activity, and gives the keyboard back", async () => {
  act(() => setPrefs({ hidden: true }));
  page(three, names);
  const terminal = () => !!active().closest(".pane");
  for (const [id, within] of [["filter", ".filter input"], ["activity", ".activity, [data-eye]"]] as const) {
    const before = active();
    run(id);
    expect([!!$(".sidebar.over"), !!active().closest(within)]).toEqual([true, true]);
    press("Escape");
    await settle();
    expect([!!$(".sidebar"), active() === before || terminal()]).toEqual([false, true]);
  }
});

it("finds a server's panes by the picker below version 3 too", async () => {
  const { workspace } = page(three, {}, 2);
  run("picker");
  expect(hitNames().length).toBe(3);
  press("Enter");
  await settle();
  expect(workspace.arrangement.focused.value).toBe(2);
});

it("shows the session's folder where a host's name stood, in the picker and in Activity", () => {
  const { status } = page([[1], [2, 3]], names);
  status(3, { program: "htop" });
  run("picker");
  expect(all(".hit .sub").map((el) => el.textContent)).toEqual(["~/api", "", "", "~/api"]);
  expect($(".hit .sub bdi").getAttribute("dir")).toBe("ltr");
  expect($("#hit-s1").getAttribute("aria-label")).toBe("web, ~/api");
  type(field(), "htop orders");
  // Without its session's row, a pane says which session, after the folder.
  expect(all(".hit .sub").map((el) => el.textContent)).toEqual(["~/api › orders"]);
  type(field(), "atlas");
  expect(hitNames()).toEqual([]);
  press("Escape");
  status(2, { attention: { atMs: 999_000n } });
  run("activity");
  expect($(".act .sub").textContent).toBe("~/api");
});

it("closes the picker at a click on its backdrop, not at the press, which it keeps", async () => {
  page(three, names);
  focusedRow();
  run("picker");
  const backdrop = $("dialog");
  const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
  act(() => void backdrop.dispatchEvent(down));
  expect([down.defaultPrevented, !!$("dialog")]).toEqual([true, true]);
  act(() => backdrop.click());
  await settle();
  expect([$("dialog"), active().dataset.key]).toEqual([null, "s1"]);
});

it("opens by Return in the filter the first row the words found, not one listed for what it holds", async () => {
  const { workspace, status } = page([[1], [2, 3]], names);
  status(3, { program: "htop" });
  run("filter");
  type(filter(), "htop");
  expect(rowNames()).toEqual(["orders", "htop"]);
  press("Enter");
  await settle();
  expect(workspace.arrangement.focused.value).toBe(3);
});

it("opens by the picker the session named by the words before one in a folder that holds them", async () => {
  const { workspace } = page(three, { 1: "web", 2: "orders", 3: "api" });
  run("picker");
  type(field(), "api");
  expect(chosen()).toBe("api");
  press("Enter");
  await settle();
  expect(workspace.arrangement.focused.value).toBe(3);
});

it("indents a row only right under the row that holds it", () => {
  const { status } = page([[1], [2, 3], [4]], { 1: "web", 2: "top", 4: "top queue" });
  status(3, { program: "htop" });
  run("picker");
  type(field(), "top");
  // Ranked after another session, the pane says where it is rather than stand under it.
  expect(all(".hit").map((el) => [el.id, el.style.paddingLeft !== ""])).toEqual([["hit-s2", false], ["hit-s4", false], ["hit-p3", false], ["hit-p2", false]]);
  expect($("#hit-p3 .sub").textContent).toContain("› top");
  type(field(), "");
  expect($("#hit-p3").style.paddingLeft).not.toBe("");
});

it("hands on the keyboard of a row that ends before its session is said to", async () => {
  for (const filtered of [false, true]) {
    const { server } = page(three, names);
    if (filtered) {
      run("filter");
      type(filter(), "~");
    }
    await act(async () => $('.row[data-session="2"]').focus());
    // The pane first: its row draws nothing, and the list has not changed yet.
    await act(async () => void server.say({ case: "event", value: { pane: 2, kind: { case: "exited", value: 0 } as never } }));
    await act(async () => void server.say({ case: "event", value: { pane: 0, kind: { case: "sessionClosed", value: 2 } } }));
    await settle();
    expect(active().dataset.session).toMatch(/^[13]$/);
    act(() => render(null, document.body));
    stops.splice(0).forEach((stop) => stop());
    ui.filter.value = undefined;
  }
});

it("folds nothing while a filter is on", () => {
  const { status } = page([[1], [2, 3]], names);
  status(3, { program: "htop" });
  run("filter");
  type(filter(), "htop");
  const shown = rowNames();
  act(() => $('.row[data-session="2"]').focus());
  press("ArrowLeft");
  press("ArrowLeft");
  expect(active().dataset.key).toBe("host");
  press("Enter");
  expect(prefs.value.folded).toBeFalsy();
  act(() => commands.filter.run());
  press("Escape");
  run("toList");
  expect(rowNames()).toContain("orders");
  expect(shown).toEqual(["orders", "htop"]);
});

it("names a nested pane's session in its label", () => {
  const { status } = page([[1], [2, 3]], names);
  status(3, { program: "htop" });
  run("picker");
  expect($("#hit-p3").getAttribute("aria-label")).toBe("htop, orders");
});

it("puts the keyboard on the eye for an Activity on a side with nothing in it", async () => {
  page(three, names);
  focusedRow();
  run("activity");
  expect(active().hasAttribute("data-eye")).toBe(true);
  press("Escape");
  await settle();
  expect([$(".activity"), active().dataset.key]).toEqual([null, "s1"]);
});

it("still says it is reconnecting, and what the host says is wrong, while Activity has the list's place", () => {
  const { link } = page(three, names);
  run("activity");
  act(() => void (link.error.value = "The server cannot be started."));
  expect($(".sidebar [role=alert]").textContent).toBe("The server cannot be started.");
  act(() => {
    link.error.value = "";
    link.state.value = "connecting";
  });
  expect($(".sidebar .said").textContent).toBe("Reconnecting…");
});

const listed = (workspace: Workspace, sessions: Record<number, string>) =>
  act(() =>
    workspace.events.list!(
      create(ListReplySchema, {
        panes: Object.keys(sessions).map((id) => info(Number(id))),
        sessions: Object.entries(sessions).map(([id, name]) => ({ session: Number(id), name, tabs: [{ tab: Number(id), root: leaf(Number(id)) }] })),
        nowMs: 1_000_000n,
      }),
    ),
  );

it("ranks again only as the words change: a new row goes last, and the highlight stays", () => {
  const { workspace } = page(three, { 1: "web", 2: "build tests", 3: "docs" });
  run("picker");
  type(field(), "build");
  expect([hitNames(), chosen()]).toEqual([["build tests"], "build tests"]);
  listed(workspace, { 1: "web", 2: "build tests", 3: "docs", 4: "build" });
  expect([hitNames(), chosen()]).toEqual([["build tests", "build"], "build tests"]);
  type(field(), "buil");
  type(field(), "build");
  expect(hitNames()).toEqual(["build", "build tests"]);
});

it("opens by Return in the filter the best-ranked match, and moves no row", async () => {
  const { workspace } = page(three, { 1: "web", 2: "old api", 3: "api" });
  run("filter");
  type(filter(), "api");
  expect(rowNames()).toEqual(["web", "old api", "api"]);
  press("Enter");
  await settle();
  expect([workspace.arrangement.focused.value, rowNames()]).toEqual([3, ["web", "old api", "api"]]);
});

it("names a nested pane's session in its label also when it shows a folder", () => {
  page([[1], [2, 3]], names);
  run("picker");
  expect($("#hit-p3 .sub").textContent).toBe("api");
  expect($("#hit-p3").getAttribute("aria-label")).toMatch(/, api, orders$/);
});

it("lets a list brought up go although a press in it is never reported as released", async () => {
  act(() => setPrefs({ hidden: true }));
  page(three, names);
  const down = (on: Element) => act(() => void on.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  // FakeView's terminal takes no keyboard of the document's: something outside does.
  const out = document.createElement("button");
  const leave = () => act(async () => out.focus());
  // The window is left during the press.
  run("toList");
  down($(".sidebar"));
  act(() => void dispatchEvent(new Event("blur")));
  document.body.append(out);
  await leave();
  expect($(".sidebar")).toBeNull();
  // The keyboard goes during the press, and the next press is elsewhere.
  run("toList");
  down($(".sidebar"));
  await leave();
  expect($(".sidebar")).toBeTruthy();
  down($(".panes"));
  await settle();
  expect($(".sidebar")).toBeNull();
  out.remove();
});

it("is not shut by the close of the dialog before it, which the browser sends late", async () => {
  page(three, names);
  const open = (kind: "picker" | "sessions" | "keys" | "end") =>
    act(() => {
      ui.dialog.value =
        kind === "keys" ? { kind } : kind === "end" ? { kind, session: 1, name: "web", several: false, why: "" } : { kind: "picker", sessions: kind === "sessions" };
    });
  const lateClose = (dialog: Element) => act(() => void dialog.dispatchEvent(new Event("close")));
  for (const other of ["picker", "sessions", "keys", "end"] as const) {
    for (const [first, next] of [["picker", other], [other, "picker"]] as const) {
      open(first);
      const old = $("dialog");
      act(() => void (ui.dialog.value = undefined));
      open(next);
      lateClose(old);
      expect([first, next, ui.dialog.value?.kind]).toEqual([first, next, next === "sessions" ? "picker" : next]);
      // The browser's own close of the one that is there still closes it.
      lateClose($("dialog"));
      expect(ui.dialog.value).toBeUndefined();
    }
  }
});
