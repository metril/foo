// @vitest-environment happy-dom
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Agent_State, Attached_Mode, NodeSchema } from "./gen/foo_pb.ts";
import type { LinkState } from "./link/link.ts";
import { panesOf } from "./model/status.ts";
import { PaneStream } from "./pane.ts";
import { connection, FakeView } from "./testing.ts";
import type { FooClient } from "./wire/client.ts";
import { Workspace } from "./workspace.ts";

let hidden = false;
let stops: (() => void)[] = [];
beforeEach(() => {
  hidden = false;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function show(visible: boolean) {
  hidden = !visible;
  document.dispatchEvent(new Event("visibilitychange"));
}

const panes = (...ids: number[]) => ids.map((pane) => ({ pane, name: "shell", cwd: "/", title: "" }));
function setup(version = 0) {
  const ws = new Workspace();
  const server = connection(ws.events);
  server.client.version = version;
  if (version >= 3) server.client.instance = "abc";
  const link = {
    client: signal<FooClient | undefined>(server.client),
    serverUp: signal(true),
    state: signal<LinkState>("online"),
    error: signal(""),
    typing: signal(false),
    startServer: vi.fn(),
    hostId: "h",
  };
  stops.push(ws.follow(link));
  const list = (...ids: number[]) => server.say({ case: "listReply", value: { panes: panes(...ids) } }, server.all("list")[0]!.id);
  return { ws, server, link, list, shown: () => ws.arrangement.focused.value };
}
const listed = (ws: Workspace) => [...ws.model.panes.value.keys()];
/** A pane's stream and terminal, as its card makes them. */
function open(ws: Workspace, pane: number) {
  const view = new FakeView();
  const stream = new PaneStream(pane, view);
  ws.streams.open(stream);
  return { view, stream };
}
type Server = ReturnType<typeof connection>;
const attached = (server: Server, pane: number) =>
  server.say({ case: "attached", value: { pane, mode: Attached_Mode.REPLAY, startSeq: 7n, cols: 80, rows: 24 } });
/** The shown pane's stream, attached and live at position 7. */
async function live(ws: Workspace, server: Server) {
  const made = open(ws, ws.arrangement.focused.value);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  attached(server, made.stream.pane);
  return made;
}

it("shows the session shown before, else the first", () => {
  const first = setup();
  first.list(4, 5, 6);
  expect(first.ws.arrangement.focused.value).toBe(4);
  first.ws.arrangement.show({ session: 5 });

  const again = setup();
  again.list(4, 5, 6);
  expect(again.ws.arrangement.focused.value).toBe(5);
});

it("detaches after 10 s hidden and catches up when shown", async () => {
  const { ws, server, list } = setup();
  list(1);
  await live(ws, server);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  show(false);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(server.all("detach")).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(server.all("detach")).toMatchObject([{ pane: 1 }]);
  vi.useRealTimers();
  show(true);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(2));
  expect(server.all("attach")[1]!.haveSeq).toBe(7n);
});

it("a 9 s glance elsewhere sends nothing", async () => {
  const { ws, server, list } = setup();
  list(1);
  await live(ws, server);
  const before = server.sent.length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  show(false);
  await vi.advanceTimersByTimeAsync(9_000);
  show(true);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(server.sent).toHaveLength(before);
});

it("a short glance away and back with the terminal focused sends nothing", async () => {
  const { ws, server, list } = setup();
  list(1);
  const { stream } = await live(ws, server);
  const before = server.sent.length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dispatchEvent(new Event("blur"));
  await vi.advanceTimersByTimeAsync(9_999);
  dispatchEvent(new Event("focus"));
  stream.focused(true);
  show(false);
  await vi.advanceTimersByTimeAsync(9_000);
  show(true);
  stream.focused(true);
  expect(server.sent).toHaveLength(before);

  // After longer, another client may have taken over.
  dispatchEvent(new Event("blur"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(server.sent).toHaveLength(before);
  dispatchEvent(new Event("focus"));
  stream.focused(true);
  expect(server.all("focus")).toHaveLength(1);
});

it("counts an absence from the latest time the window was left", async () => {
  const { ws, server, list } = setup();
  list(1);
  const { stream } = await live(ws, server);
  const before = server.sent.length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dispatchEvent(new Event("blur"));
  await vi.advanceTimersByTimeAsync(5_000);
  dispatchEvent(new Event("blur"));
  dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(20_000);
  stream.focused(true);
  expect(server.sent).toHaveLength(before);
});

it("drops an old error with the connection, and once a request succeeds", async () => {
  const { ws, server, link, list } = setup();
  list(1);
  link.error.value = "Couldn't start a session: too many panes";
  link.client.value = undefined;
  expect(link.error.value).toBe("");

  link.error.value = "no room";
  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: panes(1) } }, next.all("list")[0]!.id);
  await vi.waitFor(() => expect(link.error.value).toBe(""));
  expect(server.all("list")).toHaveLength(1);
});

it("keeps the screen while the connection is down, and attaches on the next one", async () => {
  const { ws, server, link, list } = setup();
  list(1);
  const { stream } = await live(ws, server);
  link.client.value = undefined;
  expect(stream.state.value).toBe("offline");
  expect(listed(ws)).toHaveLength(1);

  const next = connection(ws.events);
  link.client.value = next.client;
  await vi.waitFor(() => expect(next.all("attach")).toMatchObject([{ pane: 1, haveSeq: 7n }]));
  expect(next.all("list")).toHaveLength(1);
});

it("denies every policy request", () => {
  const { server } = setup();
  for (const [id, category] of ["clipboard_write", "notifications", "open_links", "clipboard_read"].entries()) {
    server.say({ case: "policyRequest", value: { pane: 1, category, detail: "x" } }, id + 1);
  }
  expect(server.sent.filter((m) => "body" in m && m.body.case === "policyReply")).toMatchObject(
    [1, 2, 3, 4].map((id) => ({ id, body: { value: { allow: false } } })),
  );
});

it("an ended session leaves the list and gives way to the most recently used", () => {
  const { ws, server, list } = setup();
  list(1, 2, 3);
  ws.arrangement.show({ session: 2 });
  const exited = (pane: number) => server.say({ case: "event", value: { pane, kind: { case: "exited", value: 0 } } });
  exited(2);
  expect(listed(ws)).toEqual([1, 3]);
  expect(ws.arrangement.focused.value).toBe(1);
  exited(1);
  expect(ws.arrangement.focused.value).toBe(3);
  exited(3);
  expect(ws.arrangement.focused.value).toBe(0);
});

it("follows what events say about the sessions", () => {
  const { ws, server, list } = setup();
  list();
  const event = (pane: number, kind: object) => server.say({ case: "event", value: { pane, kind: kind as never } });
  event(9, { case: "created", value: panes(9)[0] });
  expect(ws.arrangement.focused.value).toBe(9);
  event(9, { case: "title", value: "t" });
  event(9, { case: "cwd", value: "/srv" });
  event(9, { case: "renamed", value: "web" });
  event(9, { case: "asksSecret", value: true });
  expect([...ws.model.panes.value.values()]).toMatchObject([{ pane: 9, title: "t", cwd: "/srv", name: "web", asksSecret: true }]);
});

it("creates a session and shows it", async () => {
  const { ws, server, list } = setup();
  list(1);
  const created = ws.create();
  server.say({ case: "createReply", value: { pane: 2 } }, server.all("create")[0]!.id);
  await created;
  server.say({ case: "event", value: { pane: 2, kind: { case: "created", value: panes(2)[0]! } } });
  expect(ws.arrangement.focused.value).toBe(2);
});

it("starts the server first when there is none", () => {
  const { ws, server, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void ws.create();
  expect(link.startServer).toHaveBeenCalledOnce();

  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toHaveLength(1);
  expect(server.all("create")).toEqual([]);
});

it("does not save a request up while the host is out of reach", () => {
  const { ws, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  link.state.value = "offline";
  void ws.create();

  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("does not create a session long after the server failed to start", () => {
  const { ws, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void ws.create();
  link.error.value = "no room";

  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("says why a session could not be started or ended", async () => {
  const { ws, server, link, list } = setup();
  list(1);
  const refuse = (id: number, message: string) => server.say({ case: "error", value: { code: "spawn_failed", message } }, id);
  const created = ws.create();
  refuse(server.all("create")[0]!.id, "too many panes");
  await created;
  expect(link.error.value).toBe("Couldn't start a session.");
  const ended = ws.end(1);
  expect(link.error.value).toBe("");
  refuse(server.all("kill")[0]!.id, "no such pane");
  await ended;
  expect(link.error.value).toBe("Couldn't end the session.");
  // A request cut off by the connection is no news.
  link.error.value = "";
  const cut = ws.create();
  server.client.close();
  await cut;
  expect(link.error.value).toBe("");
});

it("drops a session still wanted when the host goes out of reach", () => {
  const { ws, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void ws.create();
  link.state.value = "offline";
  link.state.value = "online";

  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("forgets the sessions on log out, and ends one on request", async () => {
  const { ws, server, link, list } = setup();
  list(1, 2);
  void ws.end(2);
  expect(server.all("kill")).toMatchObject([{ pane: 2 }]);
  link.state.value = "login";
  expect(listed(ws)).toEqual([]);
});

it("keeps an ended session on screen while its field holds typing, and then shows the next", async () => {
  const { ws, server, list } = setup();
  list(1, 2);
  const { stream } = await live(ws, server);
  // What the field does when the pane ends under it.
  vi.spyOn(stream, "ended").mockImplementation(() => void (stream.holding = true));
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect(listed(ws)).toEqual([2]);
  expect([ws.arrangement.focused.value, listed(ws)]).toEqual([1, [2]]);
  // As the field does when it closes.
  stream.holding = false;
  stream.released!();
  expect([ws.arrangement.focused.value, ws.arrangement.mounted.value]).toEqual([2, [2]]);
});

it("keeps it too when a new connection no longer lists it, until another is chosen", async () => {
  const { ws, server, link, list } = setup();
  list(1, 2);
  const { stream } = await live(ws, server);
  stream.holding = true;
  const next = connection(ws.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: panes(2) } }, next.all("list")[0]!.id);
  expect([ws.arrangement.focused.value, listed(ws)]).toEqual([1, [2]]);
  ws.arrangement.show({ session: 2 });
  expect([ws.arrangement.focused.value, ws.arrangement.mounted.value]).toEqual([2, [2]]);
});

it.each([
  [true, true],
  [false, false],
])("gives the next terminal the keyboard when a session ends by itself only if its own had it: %s", async (had, takes) => {
  const { ws, server, list } = setup();
  list(1, 2);
  const { view, stream } = await live(ws, server);
  view.keyboard = had;
  // The person's own `exit`.
  stream.input(new TextEncoder().encode("exit\r"));
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect([ws.arrangement.focused.value, ws.arrangement.take(ws.arrangement.focused.value)]).toEqual([2, takes]);
});

it("gives it the keyboard after the person ends the shown session, or picks another", async () => {
  const { ws, server, list } = setup();
  list(1, 2, 3);
  const { view } = await live(ws, server);
  view.keyboard = false;
  void ws.end(1);
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect([ws.arrangement.focused.value, ws.arrangement.take(ws.arrangement.focused.value)]).toEqual([2, true]);
  ws.arrangement.show({ session: 3 });
  expect(ws.arrangement.take(ws.arrangement.focused.value)).toBe(true);
});

it("says what went wrong with no request waiting for it", async () => {
  const { ws, server, link, list } = setup();
  list(1, 2);
  await live(ws, server);
  const said = (code: string) => {
    server.say({ case: "error", value: { code, message: "pane 1" } });
    return link.error.value;
  };
  expect(said("screen_reset")).toBe("");
  expect(said("input_dropped")).toBe("Some input was lost.");
  expect(said("screen_disabled")).toBe("This screen may not survive a reload.");
  // It was about the session then shown.
  ws.arrangement.show({ session: 2 });
  expect(link.error.value).toBe("");
});

it("tells the link while a password field is open", async () => {
  const { ws, server, link, list } = setup();
  list(1);
  const { stream } = await live(ws, server);
  expect(link.typing.value).toBe(false);
  stream.field.value = true;
  expect(link.typing.value).toBe(true);
  ws.streams.close(stream);
  expect(link.typing.value).toBe(false);
});

// Version 3: sessions with tabs and splits.
const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
const row = (...ids: number[]) =>
  ids.length === 1 ? leaf(ids[0]!) : { weight: 1, kind: { case: "split" as const, value: { split: 100 + ids[0]!, children: ids.map(leaf) } } };
/** A session of one tab for each list of panes side by side. */
const session = (id: number, ...tabs: number[][]) => ({ session: id, tabs: tabs.map((p) => ({ tab: p[0]!, root: row(...p) })) });

/** Sessions as the server tells them, with every shown pane's card. */
async function host(...sessions: ReturnType<typeof session>[]) {
  const all = setup(3);
  const ids = sessions.flatMap((s) => s.tabs.flatMap((t) => panesOf(create(NodeSchema, t.root))));
  const list = { panes: panes(...ids), sessions, nowMs: 1_000_000n };
  all.server.say({ case: "listReply", value: list }, all.server.all("list")[0]!.id);
  const event = (pane: number, kind: object) => all.server.say({ case: "event", value: { pane, kind: kind as never } });
  const made = new Map<number, ReturnType<typeof open>>();
  /** Makes the cards of the panes now mounted. */
  const cards = () => {
    for (const pane of all.ws.arrangement.mounted.value) if (!made.has(pane)) made.set(pane, open(all.ws, pane));
    for (const [pane, card] of made) {
      if (!all.ws.arrangement.mounted.value.includes(pane)) all.ws.streams.close(card.stream), made.delete(pane);
      else if (all.ws.streams.visible.value.has(pane)) all.ws.streams.place(pane);
      else all.ws.streams.unplace(pane);
    }
  };
  const settle = async () => {
    cards();
    await new Promise((done) => setTimeout(done));
  };
  await settle();
  const requests = () => all.server.sent.flatMap((m) => ("body" in m && ["attach", "detach"].includes(m.body.case!) ? [`${m.body.case} ${(m.body.value as { pane: number }).pane}`] : []));
  return { ...all, event, made, settle, requests };
}

it.each([true, false])("only panes on screen are attached, the focused first: focus %s", async (inUse) => {
  vi.mocked(document.hasFocus).mockReturnValue(inUse);
  const { ws, server, made, settle, requests } = await host(session(1, [1, 2], [3]), session(4, [4]));
  expect(ws.arrangement.mounted.value).toEqual([1, 2]);
  expect(requests()).toEqual(["attach 1", "attach 2"]);
  expect(server.all("attach").map((a) => a.readOnly)).toEqual([!inUse, !inUse]);
  expect(server.all("focus").map((f) => f.pane)).toEqual([1]);

  ws.arrangement.focus(2);
  expect(server.all("focus").map((f) => f.pane)).toEqual([1]);
  await settle();
  expect(server.all("focus").map((f) => f.pane)).toEqual(inUse ? [1, 2] : [1]);

  ws.arrangement.show({ session: 1, tab: 3 });
  await settle();
  expect(requests().slice(2)).toEqual(["detach 1", "detach 2", "attach 3"]);
  expect([...made.keys()].sort()).toEqual([1, 2, 3]);
  // Alone on screen it has no one to go before. A page not in use says which
  // pane goes first, which takes no size, but not that the focus moved.
  expect(server.all("focus")).toHaveLength(inUse ? 2 : 1);
  ws.arrangement.beside(4);
  await settle();
  expect([...ws.streams.visible.value]).toEqual([3, 4]);
  expect(server.all("focus").map((f) => f.pane)).toEqual(inUse ? [1, 2, 4] : [1, 4]);
  ws.arrangement.leave(4);
  await settle();
  expect([...ws.streams.visible.value]).toEqual([3]);
});

it.each([true, false])("a recent pane comes back with have_seq; the ninth is gone: focus %s", async (inUse) => {
  vi.mocked(document.hasFocus).mockReturnValue(inUse);
  const ids = Array.from({ length: 10 }, (_, i) => i + 1);
  const { ws, server, made, settle } = await host(...ids.map((id) => session(id, [id])));
  attached(server, 1);
  const first = made.get(1)!;
  ws.arrangement.show({ session: 2 });
  await settle();
  ws.arrangement.show({ session: 1 });
  await settle();
  expect(server.all("attach").at(-1)).toMatchObject({ pane: 1, haveSeq: 7n });
  for (const id of ids.slice(1, 9)) {
    ws.arrangement.show({ session: id });
    await settle();
  }
  // 9 on screen, and the eight before it.
  expect(made.get(1)).toBe(first);
  expect(first.view.disposed).toBe(false);
  ws.arrangement.show({ session: 10 });
  await settle();
  expect(first.view.disposed).toBe(true);
  expect(ws.arrangement.mounted.value).toEqual(ids.slice(1));
});

it.each([true, false])("a split by another client keeps the terminal, the focus and the field: focus %s", async (inUse) => {
  vi.mocked(document.hasFocus).mockReturnValue(inUse);
  const { ws, server, made, event, settle, shown } = await host(session(1, [1]));
  attached(server, 1);
  const card = made.get(1)!;
  card.stream.field.value = true;
  card.stream.keeps = () => true;
  ws.arrangement.take(1);
  event(2, { case: "created", value: panes(2)[0] });
  event(0, { case: "session", value: session(1, [1, 2]) });
  await settle();
  expect(ws.arrangement.shown.value.map((s) => panesOf(s.root))).toEqual([[1, 2]]);
  expect([shown(), ws.arrangement.take(1), ws.arrangement.take(2)]).toEqual([1, false, false]);
  expect([made.get(1), card.view.disposed, card.stream.field.value]).toEqual([card, false, true]);
  expect(server.all("detach")).toEqual([]);
});

it("leaves out a pane it does not know yet", async () => {
  const { ws, event } = await host(session(1, [1]));
  event(0, { case: "session", value: session(1, [1, 2]) });
  expect(ws.arrangement.shown.value.map((s) => panesOf(s.root))).toEqual([[1]]);
});

it.each([
  [true, true],
  [false, false],
])("a pane that ends gives the keyboard to its neighbour only if it had it: %s", async (had, takes) => {
  const { ws, made, event, shown } = await host(session(1, [1, 2, 3]), session(4, [4]));
  ws.arrangement.focus(2);
  ws.arrangement.take(2);
  made.get(2)!.view.keyboard = had;
  made.get(2)!.stream.input(new TextEncoder().encode("\x04"));
  event(2, { case: "exited", value: 0 });
  // Its space goes to the two beside it: the one now where it was.
  expect([shown(), ws.arrangement.take(shown())]).toEqual([3, takes]);
});

it.each([
  ["nothing", ""],
  ["a line half typed", "rm -r"],
])("puts the keyboard on the neighbour's card, not in its terminal, when another ends the pane: after %s", async (_, typed) => {
  const { ws, made, event, shown } = await host(session(1, [1, 2]));
  ws.arrangement.focus(2);
  ws.arrangement.take(2);
  made.get(2)!.view.keyboard = true;
  if (typed) made.get(2)!.stream.input(new TextEncoder().encode(typed));
  event(2, { case: "exited", value: 0 });
  expect([shown(), ws.arrangement.take(1), ws.arrangement.takeCard(1)]).toEqual([1, false, true]);
});

it.each([
  ["Ctrl+C", ["\x03"], false, true],
  ["Return", ["exit\r"], false, true],
  ["a key at a shell", ["q"], false, false],
  ["a Return with more typed after it", ["exit\r", "x"], false, false],
  ["a Return with an arrow after it", ["\r", "\x1b[A"], false, false],
  ["q on the alternate screen", ["q"], true, true],
  ["Q there", ["Q"], true, true],
  ["ZZ there", ["Z", "Z"], true, true],
  ["F10 there", ["\x1b[21~"], true, true],
  ["Ctrl+X there", ["\x18"], true, true],
  ["Ctrl+Q there", ["\x11"], true, true],
  ["text there, as in an editor", ["q", "a"], true, false],
  ["an arrow there", ["\x1b[B"], true, false],
])("takes a program's end to be the person's doing only by the last key: %s", async (_, typed, alt, theirs) => {
  const { ws, made, event } = await host(session(1, [1, 2]));
  ws.arrangement.focus(2);
  ws.arrangement.take(2);
  const { view, stream } = made.get(2)!;
  view.keyboard = true;
  view.alt = alt;
  for (const key of typed) stream.input(new TextEncoder().encode(key));
  // What the terminal says of the mouse is not typed.
  stream.input(new TextEncoder().encode("\x1b[<0;1;1M"), true);
  event(2, { case: "exited", value: 0 });
  expect([ws.arrangement.take(1), ws.arrangement.takeCard(1)]).toEqual([theirs, !theirs]);
});

it("another pane ending moves nothing", async () => {
  const { ws, event, shown } = await host(session(1, [1, 2]));
  ws.arrangement.take(1);
  event(2, { case: "exited", value: 0 });
  expect([shown(), ws.arrangement.take(1)]).toEqual([1, false]);
});

it("a closed tab or session gives way to its neighbour tab, else the most recent session", async () => {
  const { ws, event, shown } = await host(session(1, [1], [2]), session(3, [3]), session(4, [4]));
  ws.arrangement.show({ session: 4 });
  ws.arrangement.show({ session: 1, tab: 2 });
  event(2, { case: "exited", value: 0 });
  event(0, { case: "session", value: session(1, [1]) });
  expect(shown()).toBe(1);
  event(1, { case: "exited", value: 0 });
  event(0, { case: "sessionClosed", value: 1 });
  expect(shown()).toBe(4);
  expect(ws.arrangement.order.value).toEqual([4, 3]);
});

it.each([true, false])("hidden for 10 s all detach; shown again all attach: focus %s", async (inUse) => {
  vi.mocked(document.hasFocus).mockReturnValue(inUse);
  const { server, requests, ws } = await host(session(1, [1, 2]));
  ws.arrangement.focus(2);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  show(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests().slice(2)).toEqual(["detach 1", "detach 2"]);
  vi.useRealTimers();
  show(true);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(4));
  expect(requests().slice(4)).toEqual(["attach 2", "attach 1"]);
});

it("a held password field keeps its pane's place", async () => {
  const { ws, made, event, settle, shown } = await host(session(1, [1, 2]), session(3, [3]));
  const { stream, view } = made.get(1)!;
  stream.keeps = () => true;
  view.keyboard = false;
  // Another client moves it to a session of its own.
  event(0, { case: "session", value: session(1, [2]) });
  event(0, { case: "session", value: session(5, [1]) });
  await settle();
  expect(ws.arrangement.shown.value.map((s) => [s.session, panesOf(s.root)])).toEqual([[1, [1, 2]]]);
  expect([shown(), ws.streams.visible.value.has(1), made.get(1)!.stream]).toEqual([1, true, stream]);
  stream.keeps = () => false;
  ws.streams.released();
  expect(ws.arrangement.shown.value.map((s) => [s.session, panesOf(s.root)])).toEqual([[1, [2]]]);
  expect(shown()).toBe(2);
});

it("comes back to the session, tab, pane and beside after a reload", async () => {
  const first = await host(session(1, [1], [2, 5]), session(3, [3]));
  first.ws.arrangement.show({ session: 1, tab: 2, pane: 5 });
  first.ws.arrangement.beside(3);
  first.ws.arrangement.focus(5);

  const again = await host(session(1, [1], [2, 5]), session(3, [3]));
  expect(again.ws.arrangement.shown.value.map((s) => [s.session, s.tab])).toEqual([[1, 2], [3, 3]]);
  expect(again.shown()).toBe(5);
});

it("ends every pane of a session", async () => {
  const { ws, server } = await host(session(1, [1, 2], [3]), session(4, [4]));
  void ws.end(1);
  expect(server.all("endSession")).toMatchObject([{ session: 1, force: true }]);
});

const status = (atMs: bigint) => ({ agent: { state: Agent_State.DONE, atMs } });
const saved = () => JSON.parse(localStorage.getItem("foo.seen.h.abc") ?? "{}") as Record<string, { agent: number }>;

it("looks at what is on screen only while connected, visible and focused", async () => {
  const { ws, link, event } = await host(session(1, [1]), session(2, [2]));
  vi.mocked(document.hasFocus).mockReturnValue(false);
  event(1, { case: "status", value: status(5n) });
  expect(ws.seen.at(1)?.agent).toBeUndefined();
  vi.mocked(document.hasFocus).mockReturnValue(true);
  dispatchEvent(new Event("focus"));
  expect(saved()[1]?.agent).toBe(5);
  event(2, { case: "status", value: status(6n) });
  expect(saved()[2]).toBeUndefined();
  link.client.value = undefined;
  ws.arrangement.show({ session: 2 });
  expect(saved()[2]).toBeUndefined();
});

it("two windows, one behind, write once for each event", async () => {
  const ahead = await host(session(1, [1]));
  const behind = await host(session(1, [1]));
  const write = vi.spyOn(localStorage, "setItem");
  const told = () => {
    // What the browser tells the other window of each write.
    for (const _ of write.mock.calls) dispatchEvent(new StorageEvent("storage", { key: "foo.seen.h.abc" }));
  };
  const seen = () => write.mock.calls.filter(([name]) => name === "foo.seen.h.abc").length;
  ahead.event(1, { case: "status", value: status(5n) });
  told();
  expect(seen()).toBe(1);
  told();
  expect(seen()).toBe(1);
  // The other hears of it later.
  behind.event(1, { case: "status", value: status(5n) });
  expect(seen()).toBe(1);
  ahead.event(1, { case: "status", value: status(9n) });
  told();
  ahead.event(1, { case: "title", value: "t" });
  behind.event(1, { case: "title", value: "t" });
  behind.ws.arrangement.focus(1);
  told();
  expect(seen()).toBe(2);
});

it("keeps what was saved through an event that comes before the list", () => {
  const first = setup();
  first.list(4, 5);
  first.ws.arrangement.show({ session: 5 });

  const again = setup();
  again.server.say({ case: "event", value: { pane: 4, kind: { case: "title", value: "t" } } });
  again.list(4, 5);
  expect(again.shown()).toBe(5);
});

// Sizes: only a page in use sets them.
const frame = () => new Promise((done) => requestAnimationFrame(done));
const resizes = (server: Server) => server.all("resize").map((r) => `${r.pane} ${r.cols}x${r.rows}`);
const press = () => dispatchEvent(new Event("pointerdown"));
const resized = (all: Awaited<ReturnType<typeof host>>, pane: number, cols: number, rows: number) =>
  all.event(pane, { case: "resized", value: { pane, cols, rows } });
/** Every pane answered and caught up, at the size its terminal fits. */
async function caughtUp(all: Awaited<ReturnType<typeof host>>, ...ids: number[]) {
  for (const pane of ids) attached(all.server, pane);
  await new Promise((done) => setTimeout(done));
}
/** Every pane's terminal now fits `cols` columns. */
function refit(all: Awaited<ReturnType<typeof host>>, cols: number) {
  for (const { view, stream } of all.made.values()) {
    view.fits = { ...view.fits, cols };
    stream.fit();
  }
  return frame();
}

it("a page not in use attaches to read, and sizes nothing", async () => {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const all = await host(session(1, [1]));
  await caughtUp(all, 1);
  all.event(2, { case: "created", value: panes(2)[0] });
  all.event(0, { case: "session", value: session(1, [1, 2]) });
  await all.settle();
  await caughtUp(all, 2);
  await refit(all, 40);
  all.ws.arrangement.focus(2);
  all.made.get(2)!.stream.focused(true);
  await all.settle();
  expect(all.server.all("attach").map((a) => [a.pane, a.readOnly])).toEqual([[1, true], [2, true]]);
  expect(resizes(all.server)).toEqual([]);
  // Priority alone takes no size.
  expect(all.server.all("focus").map((f) => f.pane)).toEqual([]);
});

it("used, it attaches to write and sizes every pane on screen", async () => {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const all = await host(session(1, [1, 2]));
  await caughtUp(all, 1, 2);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  press();
  await vi.waitFor(() => expect(all.server.all("attach")).toHaveLength(4));
  expect(all.server.all("attach").slice(2)).toMatchObject([
    { pane: 1, readOnly: false, cols: 80, haveSeq: 7n },
    { pane: 2, readOnly: false, cols: 80, haveSeq: 7n },
  ]);
});

it("keeps what is typed as the page comes into use", async () => {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const all = await host(session(1, [1]));
  await caughtUp(all, 1);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  press();
  all.made.get(1)!.stream.input(new TextEncoder().encode("ls"));
  await vi.waitFor(() => expect(all.server.sent.at(-1)).toMatchObject({ input: "ls" }));
  expect(all.server.all("attach")).toHaveLength(2);
});

it("another's size stops the page sizing until it is used, then every pane", async () => {
  const all = await host(session(1, [1, 2]));
  await caughtUp(all, 1, 2);
  resized(all, 1, 120, 40);
  // A change of layout here, and one pane another never touched.
  await refit(all, 60);
  expect(resizes(all.server)).toEqual([]);
  press();
  expect(resizes(all.server)).toEqual(["1 60x24", "2 60x24"]);
  press();
  expect(resizes(all.server)).toHaveLength(2);
});

it("a page without focus leaves its panes as they are when its window changes", async () => {
  const all = await host(session(1, [1, 2]));
  await caughtUp(all, 1, 2);
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await refit(all, 60);
  expect(resizes(all.server)).toEqual([]);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  press();
  expect(resizes(all.server)).toEqual(["1 60x24", "2 60x24"]);
});

it("comes back to its own arrangement, not another page's; a new page takes the last", () => {
  const first = setup();
  first.list(4, 5, 6);
  first.ws.arrangement.show({ session: 5 });
  // Another page of this browser saved since.
  localStorage.setItem("foo.shown", JSON.stringify({ slots: [[6, 6]] }));
  const reloaded = setup();
  reloaded.list(4, 5, 6);
  expect(reloaded.shown()).toBe(5);

  sessionStorage.clear();
  localStorage.setItem("foo.shown", JSON.stringify({ slots: [[6, 6]] }));
  const fresh = setup();
  fresh.list(4, 5, 6);
  expect(fresh.shown()).toBe(6);
});

// Another client moves panes: those that live on are followed or left, and only
// one that ended passes the keyboard on.
const shownNow = (ws: Workspace) => ws.arrangement.shown.value.map((s) => [s.session, panesOf(s.root)]);

it.each([
  ["to a session of its own", [session(1, [2]), session(5, [1])], [[5, [1]]]],
  ["to another tab", [{ session: 1, tabs: [{ tab: 2, root: leaf(2) }, { tab: 9, root: leaf(1) }] }], [[1, [1]]]],
  ["into another session", [session(1, [2]), session(3, [3, 1])], [[3, [3, 1]]]],
])("follows the pane being typed in %s", async (_, moves, shows) => {
  const { ws, made, event, settle, shown } = await host(session(1, [1, 2]), session(3, [3]));
  ws.arrangement.take(1);
  const card = made.get(1)!;
  card.view.keyboard = true;
  // One session at a time, so that for a moment the pane is nowhere.
  for (const value of moves) event(0, { case: "session", value });
  await settle();
  expect(shownNow(ws)).toEqual(shows);
  expect([shown(), made.get(1), card.view.disposed]).toEqual([1, card, false]);
  expect([1, 2, 3].map((pane) => ws.arrangement.take(pane))).toEqual([false, false, false]);
});

it("does not follow a moved pane without the keyboard, nor give it to another", async () => {
  const { ws, made, event, shown } = await host(session(1, [1, 2]), session(3, [3]));
  ws.arrangement.take(1);
  made.get(1)!.view.keyboard = false;
  event(0, { case: "session", value: session(1, [2]) });
  event(0, { case: "session", value: session(5, [1]) });
  expect(shownNow(ws)).toEqual([[1, [2]]]);
  expect([shown(), ws.arrangement.take(2)]).toEqual([2, false]);
});

it("keeps the focus in its half when the session there ends", async () => {
  const { ws, event, shown } = await host(session(1, [1]), session(3, [3]), session(4, [4]));
  ws.arrangement.beside(3);
  event(3, { case: "exited", value: 0 });
  expect([ws.arrangement.shown.value.map((s) => s.session), shown()]).toEqual([[1, 4], 4]);
});

it("leaves the keyboard on the list when another client makes a session after the last ended", async () => {
  const { ws, event, settle, shown } = await host(session(1, [1]));
  ws.arrangement.take(1);
  event(1, { case: "exited", value: 0 });
  await settle();
  event(2, { case: "created", value: panes(2)[0] });
  event(0, { case: "session", value: session(2, [2]) });
  expect([shown(), ws.arrangement.take(2)]).toEqual([2, false]);
});

it.each(["the end is refused", "logged out"])("forgets that the person was ending a pane once %s", async (how) => {
  const { ws, made, event, server, settle, shown } = await host(session(1, [1, 2]));
  ws.arrangement.take(1);
  if (how === "logged out") {
    ws.arrangement.ending(1);
    ws.arrangement.clear();
    ws.arrangement.update();
    await settle();
    ws.arrangement.take(1);
  } else {
    void ws.end(1);
    server.say({ case: "error", value: { code: "busy", message: "busy" } }, server.all("endSession")[0]!.id);
    await new Promise((done) => setTimeout(done));
  }
  // Ended by itself, with the keyboard elsewhere: it passes nothing on.
  const card = made.get(1)!;
  if (how === "logged out") ws.streams.open(card.stream);
  card.view.keyboard = false;
  event(1, { case: "exited", value: 0 });
  expect([shown(), ws.arrangement.take(2)]).toEqual([2, false]);
});

it("lists panes by recent use, with the last pane of the tab and the last tab of the session", async () => {
  const { ws } = await host(session(1, [1, 2, 3], [4]), session(5, [5]));
  const { arrangement } = ws;
  expect([arrangement.lastPane(), arrangement.lastTab()]).toEqual([undefined, undefined]);
  arrangement.focus(3);
  arrangement.focus(2);
  expect([arrangement.recentPanes(), arrangement.lastPane()]).toEqual([[2, 3, 1], 3]);
  arrangement.show({ session: 1, tab: 4 });
  arrangement.show({ session: 5 });
  arrangement.show({ session: 1 });
  expect([arrangement.lastPane(), arrangement.lastTab()]).toEqual([undefined, 1]);
});

it("zooms one pane for this page, and moving to another ends it", async () => {
  const { ws, settle, shown } = await host(session(1, [1, 2]));
  const drawn = () => ws.arrangement.shown.value.map((s) => panesOf(s.root));
  ws.arrangement.zoom();
  await settle();
  expect([drawn(), ws.arrangement.zoomed.value, [...ws.streams.visible.value]]).toEqual([[[1]], 1, [1]]);
  ws.arrangement.focus(2);
  expect([drawn(), ws.arrangement.zoomed.value, shown(), ws.arrangement.take(2)]).toEqual([[[1, 2]], 0, 2, true]);
  ws.arrangement.zoom();
  ws.arrangement.zoom();
  expect(drawn()).toEqual([[1, 2]]);
});

it("gives a zoomed pane's place to the one that had it in the whole tab, not in the zoom", async () => {
  // Pane 2 of three in a row: the zoom drawn alone, its centre would be the middle one's.
  const { ws, event, settle, shown } = await host(session(1, [1, 2, 3]));
  ws.arrangement.zoom();
  await settle();
  event(1, { case: "exited", value: 0 });
  await settle();
  expect([shown(), ws.arrangement.zoomed.value]).toEqual([2, 0]);
});

it("ends the zoom of a pane that is followed to another tab", async () => {
  const { ws, made, event, settle, shown } = await host(session(1, [1, 2]));
  ws.arrangement.zoom();
  await settle();
  made.get(1)!.view.keyboard = true;
  event(0, { case: "session", value: session(1, [2], [7, 1]) });
  event(7, { case: "created", value: panes(7)[0] });
  await settle();
  expect([shown(), ws.arrangement.zoomed.value]).toEqual([1, 0]);
});

it("keeps nothing for panes, tabs and sessions that are gone", async () => {
  const { ws, event, settle } = await host(session(1, [1], [2]), session(3, [3]));
  ws.arrangement.show({ session: 3 });
  ws.arrangement.show({ session: 1, tab: 2 });
  ws.arrangement.ending(2);
  event(2, { case: "exited", value: 0 });
  event(3, { case: "exited", value: 0 });
  event(0, { case: "session", value: session(1, [1]) });
  event(0, { case: "sessionClosed", value: 3 });
  await settle();
  const kept = ws.arrangement;
  expect([
    [...kept["ended"]],
    [...kept["tabs"].keys()],
    [...kept["panes"].keys()],
    kept["tabsUsed"],
    kept["panesUsed"],
    kept["used"].value,
  ]).toEqual([[], [1], [1], [1], [1], [1]]);
});
