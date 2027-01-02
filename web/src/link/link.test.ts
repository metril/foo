import "fake-indexeddb/auto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientMessageSchema, ServerMessageSchema } from "../gen/foo_pb.ts";
import { encodeFrame, FrameReader } from "../wire/frames.ts";
import { createKey, loadKey } from "./keys.ts";
import { Link, type LinkState } from "./link.ts";

class Socket {
  static all: Socket[] = [];
  static get last() {
    return Socket.all.at(-1)!;
  }
  sent: (string | Uint8Array)[] = [];
  closed = false;
  binaryType = "blob";
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  static readonly OPEN = 1;
  readyState = 0;
  send(data: string | Uint8Array) {
    // As a browser does.
    if (this.readyState === 0) throw new Error("InvalidStateError");
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  // The host's side.
  say(message: object) {
    this.readyState = Socket.OPEN;
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code = 1006) {
    this.onclose?.({ code });
  }
  get texts() {
    return this.sent.filter((s) => typeof s === "string").map((s) => JSON.parse(s) as Record<string, string>);
  }
  challenge(host_id = "host-a", password = false) {
    this.say({ t: "challenge", challenge: "c", host_id, password });
  }
  in(version = "test", name = "atlas") {
    this.say({ t: "in", key: "k", name, user: "ann", version });
  }
}

class Store {
  map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
}

let page: EventTarget & { visibilityState: string; hidden: boolean };
let address: { hash: string; pathname: string; search: string; protocol: string; host: string; reload: () => void };
let replaced: string[];
let links: Link[];

// More than `until` waits, on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(Math, "random").mockReturnValue(0);
  Socket.all = [];
  links = [];
  replaced = [];
  page = Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false });
  address = { hash: "", pathname: "/", search: "", protocol: "http:", host: "h:1", reload: vi.fn() };
  const window = new EventTarget();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("localStorage", new Store());
  vi.stubGlobal("sessionStorage", new Store());
  vi.stubGlobal("document", page);
  vi.stubGlobal("location", address);
  vi.stubGlobal("history", {
    replaceState: (_: unknown, __: string, url: string) => {
      replaced.push(url);
      address.hash = "";
    },
  });
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("dispatchEvent", window.dispatchEvent.bind(window));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Waits, in real time, for what WebCrypto and the key store do on other threads.
 * The clock and the turns are taken before any test fakes them.
 */
const clock = performance.now.bind(performance);
const turn = setImmediate;
async function until(done: () => unknown) {
  const end = clock() + 5_000;
  while (!(await done()) && clock() < end) await new Promise((r) => turn(r));
  expect(await done()).toBeTruthy();
}
const becomes = (link: Link, state: LinkState) => until(() => link.state.value === state);
const keyGone = (host: string) => until(async () => !(await loadKey(host)));
const said = (socket: Socket) => until(() => socket.texts.length);

function start(hash = "") {
  address.hash = hash;
  const link = new Link({}, "test");
  links.push(link);
  link.start();
  return link;
}
function show(visibility: "visible" | "hidden") {
  page.visibilityState = visibility;
  page.hidden = visibility === "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
}

/** A link that has logged in with a code. */
async function online() {
  const link = start("#code=abc");
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.in();
  return link;
}

it("takes the code out of the address at once", () => {
  start("#code=abc");
  expect(replaced).toEqual(["/"]);
  expect(Socket.last.url).toBe("ws://h:1/ws");
  expect(Socket.last.sent).toEqual([]);
});

it("logs in with a code, then with the key", async () => {
  const link = start("#code=abc");
  expect(link.state.value).toBe("connecting");
  Socket.last.challenge();
  await said(Socket.last);
  const [first] = Socket.last.texts;
  const key = (await loadKey("host-a"))!;
  expect(first).toMatchObject({ t: "code", code: "abc" });
  expect(Buffer.from(first!.public_key!, "base64url")).toEqual(Buffer.from(key.publicKey));
  const signed = new TextEncoder().encode("foo-web-login-1\nhost-a\nhttp://h:1\nc");
  const public_ = await crypto.subtle.importKey("raw", new Uint8Array(key.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, public_, Buffer.from(first!.sig!, "base64url"), signed)).toBe(true);

  Socket.last.in();
  expect(link.state.value).toBe("online");
  expect(link.host.value).toEqual({ name: "atlas", user: "ann", login: "ann@atlas (Foo login)" });
  expect(JSON.stringify([...(localStorage as unknown as Store).map])).not.toContain("abc");

  Socket.last.drop();
  expect(link.state.value).toBe("offline");
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "key", key: key.id });
});

it("leaves the code alone when the key works", async () => {
  await online();
  start("#code=next");
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts).toHaveLength(1);
  expect(Socket.last.texts[0]).toMatchObject({ t: "key" });
});

it("uses the code when the key it has no longer works", async () => {
  await online();
  start("#code=next");
  Socket.last.challenge();
  await said(Socket.last);
  const old = Socket.last;
  old.say({ t: "out", reason: "key" });
  await until(() => Socket.last !== old);
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "code", code: "next" });
});

it("signs nothing for a different host", async () => {
  await online();
  const link = start();
  const socket = Socket.last;
  socket.challenge("host-b");
  await becomes(link, "other-host");
  expect(socket.sent).toEqual([]);
  expect(socket.closed).toBe(true);
  expect(link.state.value).toBe("other-host");
  expect(link.host.value?.name).toBe("atlas");
  const opened = Socket.all.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Socket.all).toHaveLength(opened);

  link.acceptHost();
  Socket.last.challenge("host-b");
  await becomes(link, "login");
  expect(localStorage.getItem("foo.host")).toBe("host-b");
  expect(await loadKey("host-a")).toBeDefined();
});

it("waits 1, 2, 4 … 30 s and retries at once when shown", async () => {
  await online();
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  expect(Socket.all).toHaveLength(2);
  for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
    const opened = Socket.all.length;
    Socket.last.drop();
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(Socket.all).toHaveLength(opened);
    await vi.advanceTimersByTimeAsync(1);
    expect(Socket.all).toHaveLength(opened + 1);
  }

  // Nothing waits while hidden.
  show("hidden");
  Socket.last.drop();
  const opened = Socket.all.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Socket.all).toHaveLength(opened);
  show("visible");
  expect(Socket.all).toHaveLength(opened + 1);

  Socket.last.drop();
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(opened + 2);
});

it("starts again from nothing after a connection that lasted", async () => {
  await online();
  await vi.advanceTimersByTimeAsync(10_000);
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.in();
  await vi.advanceTimersByTimeAsync(10_000);
  const opened = Socket.all.length;
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  expect(Socket.all).toHaveLength(opened + 1);
});

it("gives up on a connection that does not log in", async () => {
  const link = start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(Socket.all[0]!.closed).toBe(true);
  expect(link.state.value).toBe("offline");
});

it("sends nothing while idle for an hour", async () => {
  await online();
  Socket.last.say({ t: "server", up: false });
  const sent = Socket.last.sent.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Socket.last.sent).toHaveLength(sent);
  expect(Socket.all).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("greets each new stream and hands out the client", async () => {
  const link = await online();
  const socket = Socket.last;
  expect(link.client.value).toBeUndefined();
  const answer = () => {
    let id = 0;
    new FrameReader((_, __, payload) => (id = fromBinary(ClientMessageSchema, payload).id)).push(socket.sent.at(-1) as Uint8Array);
    const reply = create(ServerMessageSchema, { id, body: { case: "helloReply", value: { version: 2 } } });
    socket.onmessage!({ data: new Uint8Array(encodeFrame(1, 0, toBinary(ServerMessageSchema, reply))).buffer });
  };
  socket.say({ t: "server", up: true });
  expect(link.serverUp.value).toBe(true);
  let hello: unknown;
  new FrameReader((_, __, payload) => (hello = fromBinary(ClientMessageSchema, payload).body.value)).push(socket.sent.at(-1) as Uint8Array);
  expect(hello).toMatchObject({ minVersion: 1, maxVersion: 3 });
  answer();
  await until(() => link.client.value);
  expect(link.client.value!.version).toBe(2);
  const first = link.client.value;

  socket.say({ t: "server", up: false });
  expect(link.serverUp.value).toBe(false);
  expect(link.client.value).toBeUndefined();
  // Shown again: the host is asked to look for the server.
  show("visible");
  expect(socket.texts.at(-1)).toEqual({ t: "connect" });
  link.startServer();
  expect(socket.texts.at(-1)).toEqual({ t: "start" });
  socket.say({ t: "start_failed", message: "no room" });
  expect(link.error.value).toBe("no room");

  socket.say({ t: "server", up: true });
  answer();
  await until(() => link.client.value);
  expect(link.client.value).not.toBe(first);
});

it("drops a connection that sends what cannot be read", async () => {
  const link = await online();
  Socket.last.say({ t: "server", up: true });
  Socket.last.onmessage!({ data: new Uint8Array([0]).buffer });
  expect(Socket.last.closed).toBe(true);
  expect(link.state.value).toBe("offline");
});

it("shows login, and does not retry, after the key was ended", async () => {
  await online();
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.say({ t: "out", reason: "key" });
  Socket.last.drop(1000);
  const link = links[0]!;
  await becomes(link, "login");
  expect(await loadKey("host-a")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(3_600_000);
  show("visible");
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(2);
});

it("says a used link no longer works, and keeps no key for it", async () => {
  const link = start("#code=old");
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.say({ t: "out", reason: "code" });
  await becomes(link, "login");
  expect(link.error.value).toBe("That link was already used or has expired.");
  await keyGone("host-a");
});

it("keeps an unused code when the house is full", async () => {
  const link = start("#code=abc");
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.drop(1013);
  expect(link.state.value).toBe("offline");
  await vi.advanceTimersByTimeAsync(0);
  // The key first, which the host never took.
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "key" });
  const second = Socket.last;
  second.say({ t: "out", reason: "key" });
  await until(() => Socket.last !== second);
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "code", code: "abc" });
});

it("logs in with a password, which it then forgets", async () => {
  const link = start();
  Socket.last.challenge("host-a", true);
  await becomes(link, "login");
  expect(link.passwordOffered.value).toBe(true);
  expect(Socket.last.closed).toBe(true);

  link.login("wrong one");
  expect(link.busy.value).toBe(true);
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "password", password: "wrong one" });
  Socket.last.say({ t: "out", reason: "password" });
  await until(() => link.error.value);
  expect(link.error.value).toBe("Wrong password.");
  expect(link.busy.value).toBe(false);
  await keyGone("host-a");

  link.login("right one");
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  Socket.last.in();
  expect(link.state.value).toBe("online");
  expect(link.error.value).toBe("");
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "key" });
});

it("waits as long as it is told to after too many passwords", async () => {
  const link = start();
  link.login("guess");
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  Socket.last.say({ t: "out", reason: "wait", wait_s: 4 });
  await until(() => link.error.value);
  expect(link.error.value).toBe("Too many attempts. Try again in 4 s.");
  expect(link.busy.value).toBe(true);
  // Another connection meanwhile does not lose the end of the wait.
  address.hash = "#code=abc";
  dispatchEvent(new Event("hashchange"));
  await vi.advanceTimersByTimeAsync(4000);
  expect(link.busy.value).toBe(false);
});

it("logs out, forgetting the key", async () => {
  const link = await online();
  const socket = Socket.last;
  link.logout();
  expect(socket.texts.at(-1)).toEqual({ t: "logout" });
  expect(socket.closed).toBe(true);
  expect(link.state.value).toBe("login");
  await keyGone("host-a");
});

it.each([
  ["while connecting again", async () => void (await vi.advanceTimersByTimeAsync(0))],
  ["while out of reach", async () => {}],
])("logs out %s, and says the host was not told", async (_, then) => {
  const link = await online();
  Socket.last.drop();
  await then();
  const socket = Socket.last;
  link.logout();
  expect(link.state.value).toBe("login");
  expect(socket.closed).toBe(true);
  expect(link.error.value).toBe(
    "Logged out here. The host was not reached, so it still lists this browser. " +
      "To remove it there, run `foo web logout` to find its ID, then `foo web logout ID`.",
  );
  await keyGone("host-a");
  const opened = Socket.all.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  show("visible");
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(opened);
});

it("does not reload for a newer host while a password field is open", async () => {
  const link = await online();
  link.typing.value = true;
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.in("newer");
  expect(address.reload).not.toHaveBeenCalled();
  expect(link.state.value).toBe("online");
  link.typing.value = false;
  expect(address.reload).toHaveBeenCalledOnce();
  link.typing.value = true;
  link.typing.value = false;
  expect(address.reload).toHaveBeenCalledOnce();
});

it("keeps a put-off reload for when the host is there", async () => {
  const link = await online();
  link.typing.value = true;
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  Socket.last.in("newer");
  Socket.last.drop();
  link.typing.value = false;
  expect(address.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  Socket.last.challenge();
  await said(Socket.last);
  expect(address.reload).not.toHaveBeenCalled();
  Socket.last.in("newer");
  expect(address.reload).toHaveBeenCalledOnce();
});

it("drops a put-off reload when the host serves this page again", async () => {
  const link = await online();
  link.typing.value = true;
  for (const version of ["newer", "test"]) {
    Socket.last.drop();
    await vi.advanceTimersByTimeAsync(30_000);
    Socket.last.challenge();
    await said(Socket.last);
    Socket.last.in(version);
  }
  link.typing.value = false;
  expect(address.reload).not.toHaveBeenCalled();
});

it("says that a typed password was dropped with its connection", async () => {
  const link = start();
  link.login("right one");
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  Socket.last.drop();
  expect(link.state.value).toBe("login");
  expect(link.busy.value).toBe(false);
  expect(link.error.value).toBe("The connection was interrupted. Try again.");
  const opened = Socket.all.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Socket.all).toHaveLength(opened);
});

it("says so when the server speaks no version of this page's", async () => {
  const link = await online();
  const socket = Socket.last;
  const answer = (version: number) => {
    let id = 0;
    new FrameReader((_, __, payload) => (id = fromBinary(ClientMessageSchema, payload).id)).push(socket.sent.at(-1) as Uint8Array);
    const reply = create(ServerMessageSchema, { id, body: { case: "helloReply", value: { version } } });
    socket.onmessage!({ data: new Uint8Array(encodeFrame(1, 0, toBinary(ServerMessageSchema, reply))).buffer });
  };
  socket.say({ t: "server", up: true });
  answer(0);
  await until(() => link.outdated.value);
  expect(link.client.value).toBeUndefined();
  // It closes then: what was said stays until a server is greeted.
  socket.say({ t: "server", up: false });
  expect(link.outdated.value).toBe(true);
  socket.say({ t: "server", up: true });
  answer(2);
  await until(() => link.client.value);
  expect(link.outdated.value).toBe(false);
});

it("names the Foo login the same on every visit", async () => {
  const link = start();
  link.login("right one");
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  Socket.last.in();
  expect(link.host.value?.login).toBe("Foo login");
  const again = start();
  expect(again.host.value?.login).toBe("Foo login");
});

it("reloads once for a newer host, not for ever", async () => {
  await online();
  expect(address.reload).not.toHaveBeenCalled();
  for (const _ of [1, 2]) {
    start();
    Socket.last.challenge();
    await said(Socket.last);
    Socket.last.in("newer");
  }
  expect(address.reload).toHaveBeenCalledOnce();
});

it("takes a code from a link opened in the same tab", async () => {
  const link = start();
  Socket.last.challenge();
  await becomes(link, "login");
  address.hash = "#code=late";
  dispatchEvent(new Event("hashchange"));
  expect(address.hash).toBe("");
  Socket.last.challenge();
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "code", code: "late" });
});

it("does not send a password typed for one host to another", async () => {
  await online();
  Socket.last.say({ t: "out", reason: "key" });
  const link = links[0]!;
  await becomes(link, "login");
  link.login("for atlas");
  Socket.last.challenge("host-b", true);
  await becomes(link, "other-host");
  expect(link.busy.value).toBe(false);
  link.acceptHost();
  Socket.last.challenge("host-b", true);
  await becomes(link, "login");
  expect(Socket.last.sent).toEqual([]);
});

it("keeps a link's code for the host that is accepted", async () => {
  await online();
  Socket.last.say({ t: "out", reason: "key" });
  await becomes(links[0]!, "login");
  const link = start("#code=for-b");
  Socket.last.challenge("host-b");
  await becomes(link, "other-host");
  link.acceptHost();
  Socket.last.challenge("host-b");
  await said(Socket.last);
  expect(Socket.last.texts[0]).toMatchObject({ t: "code", code: "for-b" });
});

it.each([
  ["bad JSON", "{"],
  ["not an object", "null"],
  ["no type", "{}"],
  ["a challenge without a host", '{"t":"challenge","challenge":"c","password":false}'],
  ["a login without a name", '{"t":"in","key":"k","user":"u","version":"v"}'],
  ["an unknown refusal", '{"t":"out","reason":"no"}'],
  ["a wait that is not a number", '{"t":"out","reason":"wait","wait_s":"1"}'],
  ["a server state that is not one", '{"t":"server","up":1}'],
  ["a failure without words", '{"t":"start_failed"}'],
])("drops a connection that says %s", async (_, data) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const link = start();
  Socket.last.onmessage!({ data });
  await until(() => Socket.all[0]!.closed);
  expect(Socket.all[0]!.closed).toBe(true);
  expect(link.state.value).toBe("offline");
});

it("ignores a message of a type it does not know", async () => {
  const link = start();
  Socket.last.say({ t: "later" });
  // Handled after it, so the other has been.
  Socket.last.say({ t: "start_failed", message: "next" });
  await until(() => link.error.value === "next");
  expect(Socket.last.closed).toBe(false);
  expect(link.state.value).toBe("connecting");
});

const broken = { open: () => { throw new Error("denied"); } };
async function blocked(link: Link) {
  await until(() => link.state.value === "blocked");
  const opened = Socket.all.length;
  expect(Socket.last.closed).toBe(true);
  await vi.advanceTimersByTimeAsync(3_600_000);
  show("visible");
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(opened);
}

it("says so when a key cannot be loaded", async () => {
  vi.stubGlobal("indexedDB", broken);
  const link = start();
  Socket.last.challenge();
  await blocked(link);
});

it("says so when a key cannot be made", async () => {
  const real = indexedDB;
  let opened = 0;
  vi.stubGlobal("indexedDB", { open: (name: string, version: number) => (opened++ ? broken.open() : real.open(name, version)) });
  const link = start("#code=abc");
  Socket.last.challenge();
  await blocked(link);
});

it("says so when a key cannot be forgotten", async () => {
  const link = await online();
  vi.stubGlobal("indexedDB", broken);
  link.logout();
  await blocked(link);
});

it("says so when a refused key cannot be forgotten", async () => {
  const link = await online();
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.challenge();
  await said(Socket.last);
  vi.stubGlobal("indexedDB", broken);
  Socket.last.say({ t: "out", reason: "key" });
  await blocked(link);
});

it("says so, and opens nothing, without localStorage", () => {
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("denied"); } });
  const link = start();
  expect(link.state.value).toBe("blocked");
  expect(Socket.all).toHaveLength(0);
});

it("leaves another tab's key alone", async () => {
  await online();
  const link = start();
  Socket.last.challenge();
  await said(Socket.last);
  const newer = await createKey("host-a");
  Socket.last.say({ t: "out", reason: "key" });
  await becomes(link, "login");
  expect((await loadKey("host-a"))?.id).toBe(newer.id);
});

it("drops a typed password when the house is full, and says why", async () => {
  const link = start();
  link.login("right one");
  Socket.last.challenge("host-a", true);
  await said(Socket.last);
  Socket.last.drop(1013);
  expect(link.state.value).toBe("login");
  expect(link.busy.value).toBe(false);
  expect(link.error.value).toBe("This host has too many pages open. Close one and try again.");
  const opened = Socket.all.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Socket.all).toHaveLength(opened);
});

it("stops a running retry when hidden", async () => {
  await online();
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.drop();
  expect(vi.getTimerCount()).toBe(1);
  show("hidden");
  expect(vi.getTimerCount()).toBe(0);
});

it("takes at most 20% off a delay", async () => {
  vi.mocked(Math.random).mockReturnValue(0.999999);
  await online();
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(0);
  Socket.last.drop();
  await vi.advanceTimersByTimeAsync(799);
  expect(Socket.all).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(2);
  expect(Socket.all).toHaveLength(3);
});

async function serving() {
  await online();
  Socket.last.say({ t: "server", up: true });
  return Socket.last;
}
const away = async (ms: number) => {
  show("hidden");
  await vi.advanceTimersByTimeAsync(ms);
  show("visible");
};
/** The requests sent, by name. */
function asked(socket: Socket) {
  const names: string[] = [];
  const reader = new FrameReader((_, __, p) => names.push(fromBinary(ClientMessageSchema, p).body.case!));
  for (const sent of socket.sent) if (typeof sent !== "string") reader.push(sent);
  return names;
}

it.each([
  ["shown after 30 s", () => away(30_000)],
  ["back on the network", async () => void dispatchEvent(new Event("online"))],
])("asks once for the list when %s, and reconnects without an answer", async (_, wake) => {
  const socket = await serving();
  await wake();
  expect(asked(socket)).toEqual(["hello", "list"]);
  await vi.advanceTimersByTimeAsync(4999);
  expect(socket.closed).toBe(false);
  await vi.advanceTimersByTimeAsync(2);
  expect(socket.closed).toBe(true);
  expect(Socket.all).toHaveLength(2);
});

it("stays on a connection that answers", async () => {
  const socket = await serving();
  dispatchEvent(new Event("online"));
  dispatchEvent(new Event("online"));
  expect(asked(socket)).toEqual(["hello", "list"]);
  socket.say({ t: "server", up: true });
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(socket.closed).toBe(false);
  expect(Socket.all).toHaveLength(1);
});

it("asks nothing after a short absence", async () => {
  const socket = await serving();
  await away(29_999);
  expect(asked(socket)).toEqual(["hello"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("replaces, on those events, a connection with no server to ask", async () => {
  await online();
  Socket.last.say({ t: "server", up: false });
  await away(30_000);
  expect(Socket.all).toHaveLength(2);
});

it("replaces an attempt that has been connecting for over 3 s", async () => {
  start();
  await vi.advanceTimersByTimeAsync(3000);
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(2);
  expect(Socket.all[0]!.closed).toBe(true);
});

it("forgets a typed password when storage is blocked", async () => {
  vi.stubGlobal("indexedDB", broken);
  const link = start();
  link.login("secret words");
  Socket.last.challenge("host-a", true);
  await becomes(link, "blocked");
  expect(link.busy.value).toBe(false);
});

it.each([
  ["back on the network", async () => void dispatchEvent(new Event("online"))],
  // Asleep: the clock moves and no timer fires.
  ["shown after 30 s", async () => {
    show("hidden");
    vi.setSystemTime(Date.now() + 30_000);
    show("visible");
  }],
])("does not send a password again when %s", async (_, wake) => {
  const link = start();
  link.login("secret words");
  const socket = Socket.last;
  socket.challenge("host-a", true);
  await said(socket);
  await vi.advanceTimersByTimeAsync(3001);
  const opened = Socket.all.length;
  await wake();
  expect(socket.closed).toBe(true);
  expect(Socket.all).toHaveLength(opened);
  expect(link.state.value).toBe("login");
  expect(link.busy.value).toBe(false);
  expect(link.error.value).toBe("The connection was interrupted. Try again.");
});

it("counts the time away of a page that started hidden", async () => {
  page.hidden = true;
  page.visibilityState = "hidden";
  const socket = await serving();
  await vi.advanceTimersByTimeAsync(30_000);
  show("visible");
  expect(asked(socket)).toEqual(["hello", "list"]);
});
