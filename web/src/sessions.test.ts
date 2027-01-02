// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Attached_Mode } from "./gen/foo_pb.ts";
import type { LinkState } from "./link/link.ts";
import { PaneStream } from "./pane.ts";
import { Sessions } from "./sessions.ts";
import { connection, FakeView } from "./testing.ts";
import type { FooClient } from "./wire/client.ts";

let hidden = false;
let stops: (() => void)[] = [];
beforeEach(() => {
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  localStorage.clear();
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
function setup() {
  const sessions = new Sessions();
  const server = connection(sessions.events);
  const link = {
    client: signal<FooClient | undefined>(server.client),
    serverUp: signal(true),
    state: signal<LinkState>("online"),
    error: signal(""),
    typing: signal(false),
    startServer: vi.fn(),
  };
  stops.push(sessions.follow(link));
  const list = (...ids: number[]) => server.say({ case: "listReply", value: { panes: panes(...ids) } }, server.all("list")[0]!.id);
  return { sessions, server, link, list };
}
/** The shown pane's stream, attached and live at position 7. */
async function live(sessions: Sessions, server: ReturnType<typeof connection>) {
  const view = new FakeView();
  const stream = new PaneStream(sessions.shown.value, view);
  sessions.open(stream);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  server.say({ case: "attached", value: { pane: stream.pane, mode: Attached_Mode.REPLAY, startSeq: 7n, cols: 80, rows: 24 } });
  return { view, stream };
}

it("shows the session shown before, else the first", () => {
  const first = setup();
  first.list(4, 5, 6);
  expect(first.sessions.shown.value).toBe(4);
  first.sessions.show(5);

  const again = setup();
  again.list(4, 5, 6);
  expect(again.sessions.shown.value).toBe(5);
});

it("detaches after 10 s hidden and catches up when shown", async () => {
  const { sessions, server, list } = setup();
  list(1);
  await live(sessions, server);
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
  const { sessions, server, list } = setup();
  list(1);
  await live(sessions, server);
  const before = server.sent.length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  show(false);
  await vi.advanceTimersByTimeAsync(9_000);
  show(true);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(server.sent).toHaveLength(before);
});

it("a short glance away and back with the terminal focused sends nothing", async () => {
  const { sessions, server, list } = setup();
  list(1);
  const { stream } = await live(sessions, server);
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
  const { sessions, server, list } = setup();
  list(1);
  const { stream } = await live(sessions, server);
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
  const { sessions, server, link, list } = setup();
  list(1);
  link.error.value = "Couldn't start a session: too many panes";
  link.client.value = undefined;
  expect(link.error.value).toBe("");

  link.error.value = "no room";
  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: panes(1) } }, next.all("list")[0]!.id);
  await vi.waitFor(() => expect(link.error.value).toBe(""));
  expect(server.all("list")).toHaveLength(1);
});

it("keeps the screen while the connection is down, and attaches on the next one", async () => {
  const { sessions, server, link, list } = setup();
  list(1);
  const { stream } = await live(sessions, server);
  link.client.value = undefined;
  expect(stream.state.value).toBe("offline");
  expect(sessions.list.value).toHaveLength(1);

  const next = connection(sessions.events);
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

it("an ended session leaves the list and the next one is shown", () => {
  const { sessions, server, list } = setup();
  list(1, 2, 3);
  sessions.show(2);
  const exited = (pane: number) => server.say({ case: "event", value: { pane, kind: { case: "exited", value: 0 } } });
  exited(2);
  expect(sessions.list.value.map((p) => p.pane)).toEqual([1, 3]);
  expect(sessions.shown.value).toBe(3);
  exited(3);
  expect(sessions.shown.value).toBe(1);
  exited(1);
  expect(sessions.shown.value).toBe(0);
});

it("follows what events say about the sessions", () => {
  const { sessions, server, list } = setup();
  list();
  const event = (pane: number, kind: object) => server.say({ case: "event", value: { pane, kind: kind as never } });
  event(9, { case: "created", value: panes(9)[0] });
  expect(sessions.shown.value).toBe(9);
  event(9, { case: "title", value: "t" });
  event(9, { case: "cwd", value: "/srv" });
  event(9, { case: "renamed", value: "web" });
  event(9, { case: "asksSecret", value: true });
  expect(sessions.list.value).toMatchObject([{ pane: 9, title: "t", cwd: "/srv", name: "web", asksSecret: true }]);
});

it("creates a session and shows it", async () => {
  const { sessions, server, list } = setup();
  list(1);
  const created = sessions.create();
  server.say({ case: "createReply", value: { pane: 2 } }, server.all("create")[0]!.id);
  await created;
  expect(sessions.shown.value).toBe(2);
});

it("starts the server first when there is none", () => {
  const { sessions, server, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void sessions.create();
  expect(link.startServer).toHaveBeenCalledOnce();

  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toHaveLength(1);
  expect(server.all("create")).toEqual([]);
});

it("does not save a request up while the host is out of reach", () => {
  const { sessions, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  link.state.value = "offline";
  void sessions.create();

  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("does not create a session long after the server failed to start", () => {
  const { sessions, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void sessions.create();
  link.error.value = "no room";

  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("says why a session could not be started or ended", async () => {
  const { sessions, server, link, list } = setup();
  list(1);
  const refuse = (id: number, message: string) => server.say({ case: "error", value: { code: "spawn_failed", message } }, id);
  const created = sessions.create();
  refuse(server.all("create")[0]!.id, "too many panes");
  await created;
  expect(link.error.value).toBe("Couldn't start a session: too many panes");
  const ended = sessions.end(1);
  expect(link.error.value).toBe("");
  refuse(server.all("kill")[0]!.id, "no such pane");
  await ended;
  expect(link.error.value).toBe("Couldn't end the session: no such pane");
  // A request cut off by the connection is no news.
  link.error.value = "";
  const cut = sessions.create();
  server.client.close();
  await cut;
  expect(link.error.value).toBe("");
});

it("drops a session still wanted when the host goes out of reach", () => {
  const { sessions, link } = setup();
  link.client.value = undefined;
  link.serverUp.value = false;
  void sessions.create();
  link.state.value = "offline";
  link.state.value = "online";

  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: [] } }, next.all("list")[0]!.id);
  expect(next.all("create")).toEqual([]);
});

it("forgets the sessions on log out, and ends one on request", async () => {
  const { sessions, server, link, list } = setup();
  list(1, 2);
  void sessions.end(2);
  expect(server.all("kill")).toMatchObject([{ pane: 2 }]);
  link.state.value = "login";
  expect(sessions.list.value).toEqual([]);
});

it("keeps an ended session on screen while its field holds typing, and then shows the next", async () => {
  const { sessions, server, list } = setup();
  list(1, 2);
  const { stream } = await live(sessions, server);
  // What the field does when the pane ends under it.
  vi.spyOn(stream, "ended").mockImplementation(() => void (stream.holding = true));
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect(sessions.list.value.map((p) => p.pane)).toEqual([2]);
  expect([sessions.shown.value, sessions.gone.value?.pane]).toEqual([1, 1]);
  stream.released!();
  expect([sessions.shown.value, sessions.gone.value]).toEqual([2, undefined]);
});

it("keeps it too when a new connection no longer lists it, until another is chosen", async () => {
  const { sessions, server, link, list } = setup();
  list(1, 2);
  const { stream } = await live(sessions, server);
  stream.holding = true;
  const next = connection(sessions.events);
  link.client.value = next.client;
  next.say({ case: "listReply", value: { panes: panes(2) } }, next.all("list")[0]!.id);
  expect([sessions.shown.value, sessions.gone.value?.pane]).toEqual([1, 1]);
  sessions.show(2);
  expect([sessions.shown.value, sessions.gone.value]).toEqual([2, undefined]);
});

it.each([
  [true, true],
  [false, false],
])("gives the next terminal the keyboard when a session ends by itself only if its own had it: %s", async (had, takes) => {
  const { sessions, server, list } = setup();
  list(1, 2);
  const { view } = await live(sessions, server);
  view.keyboard = had;
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect([sessions.shown.value, sessions.keyboard]).toEqual([2, takes]);
});

it("gives it the keyboard after the person ends the shown session, or picks another", async () => {
  const { sessions, server, list } = setup();
  list(1, 2, 3);
  const { view } = await live(sessions, server);
  view.keyboard = false;
  void sessions.end(1);
  server.say({ case: "event", value: { pane: 1, kind: { case: "exited", value: 0 } } });
  expect([sessions.shown.value, sessions.keyboard]).toEqual([2, true]);
  sessions.keyboard = false;
  sessions.show(3);
  expect(sessions.keyboard).toBe(true);
});

it("says what went wrong with no request waiting for it", async () => {
  const { sessions, server, link, list } = setup();
  list(1, 2);
  await live(sessions, server);
  const said = (code: string) => {
    server.say({ case: "error", value: { code, message: "pane 1" } });
    return link.error.value;
  };
  expect(said("screen_reset")).toBe("");
  expect(said("input_dropped")).toBe("Some input was lost.");
  expect(said("screen_disabled")).toBe("This screen may not survive a reload.");
  // It was about the session then shown.
  sessions.show(2);
  expect(link.error.value).toBe("");
});

it("tells the link while a password field is open", async () => {
  const { sessions, server, link, list } = setup();
  list(1);
  const { stream } = await live(sessions, server);
  expect(link.typing.value).toBe(false);
  stream.field.value = true;
  expect(link.typing.value).toBe(true);
  sessions.close(stream);
  expect(link.typing.value).toBe(false);
});
