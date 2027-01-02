// @vitest-environment happy-dom
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { computed, effect, signal } from "@preact/signals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSchema, ListReplySchema, type Session } from "../gen/foo_pb.ts";
import { HostModel } from "./host.ts";
import { Seen } from "./seen.ts";
import { panesOf, paneView, sessionView, steady } from "./status.ts";

afterEach(() => vi.restoreAllMocks());

const leaf = (id: number) => ({ kind: { case: "pane" as const, value: id } });
const session = (id: number, ...panes: number[]) => ({
  session: id,
  tabs: panes.map((p) => ({ tab: p, root: leaf(p) })),
});
const info = (pane: number) => ({ pane, name: "shell", cwd: "/" });
const reply = (init: MessageInitShape<typeof ListReplySchema>) => create(ListReplySchema, init);
const listed = (model: HostModel, panes: number[], sessions = panes.map((p) => session(p, p)), nowMs = 1_000_000n) =>
  model.listed(reply({ panes: panes.map(info), sessions, nowMs }), "abc", 3);
type Kind = MessageInitShape<typeof EventSchema>["kind"];
const tell = (model: HostModel, pane: number, kind: Kind) => model.event(create(EventSchema, { pane, kind }));
const made = (sessions: readonly Session[]) => sessions.map((s) => [s.session, s.tabs.flatMap((t) => panesOf(t.root))]);
const ids = (model: HostModel) => model.sessions.value.map((s) => s.session);

function host() {
  return new HostModel(() => "h1");
}

describe("version 3", () => {
  it("takes the list and keys it by host and instance", () => {
    const model = host();
    expect([model.key.value, model.layouts.value]).toEqual(["", false]);
    listed(model, [1, 2]);
    expect([model.key.value, model.layouts.value]).toEqual(["h1.abc", true]);
    expect(made(model.sessions.value)).toEqual([[1, [1]], [2, [2]]]);
    expect([...model.panes.value.keys()]).toEqual([1, 2]);
  });

  it("takes a session before its pane, and a pane before its session", () => {
    const model = host();
    listed(model, []);
    tell(model, 0, { case: "session", value: session(1, 1) });
    expect(made(model.sessions.value)).toEqual([[1, [1]]]);
    tell(model, 1, { case: "created", value: info(1) });
    tell(model, 2, { case: "created", value: info(2) });
    expect(ids(model)).toEqual([1]);
    tell(model, 0, { case: "session", value: session(2, 2) });
    expect(made(model.sessions.value)).toEqual([[1, [1]], [2, [2]]]);
    expect(model.panes.value.size).toBe(2);
  });

  it("drops an exited pane before its session changes, and ignores unknown ones", () => {
    const model = host();
    listed(model, [1, 2], [session(1, 1, 2)]);
    tell(model, 1, { case: "exited", value: 0 });
    expect([...model.panes.value.keys()]).toEqual([2]);
    expect(made(model.sessions.value)).toEqual([[1, [1, 2]]]);
    const { panes, sessions } = { panes: model.panes.value, sessions: model.sessions.value };
    tell(model, 7, { case: "title", value: "x" });
    tell(model, 7, { case: "status", value: { program: "vim" } });
    tell(model, 7, { case: "exited", value: 0 });
    tell(model, 0, { case: "sessionClosed", value: 7 });
    expect(model.panes.value).toBe(panes);
    expect(model.sessions.value).toBe(sessions);
    tell(model, 0, { case: "sessionClosed", value: 1 });
    expect(ids(model)).toEqual([]);
  });

  it("orders sessions, also one told after the order", () => {
    const model = host();
    listed(model, [1, 2]);
    tell(model, 0, { case: "order", value: { sessions: [3, 2, 1] } });
    expect(ids(model)).toEqual([2, 1]);
    tell(model, 0, { case: "session", value: session(3, 3) });
    tell(model, 0, { case: "session", value: session(4, 4) });
    expect(ids(model)).toEqual([3, 2, 1, 4]);
    tell(model, 0, { case: "session", value: { ...session(2, 2), name: "api" } });
    expect(ids(model)).toEqual([3, 2, 1, 4]);
    expect(model.sessions.value[1]!.name).toBe("api");
  });

  it("changes only what an event concerns", () => {
    const model = host();
    listed(model, [1, 2]);
    const second = computed(() => model.panes.value.get(2));
    const redrawn = vi.fn();
    const stop = effect(() => void redrawn(second.value));
    const [first, order] = [model.panes.value, model.sessions.value];
    tell(model, 1, { case: "status", value: { program: "vim" } });
    tell(model, 1, { case: "title", value: "t" });
    tell(model, 1, { case: "cwd", value: "/tmp" });
    tell(model, 1, { case: "renamed", value: "n" });
    tell(model, 1, { case: "asksSecret", value: true });
    expect(model.panes.value.get(1)).toMatchObject({ title: "t", cwd: "/tmp", name: "n", asksSecret: true, status: { program: "vim" } });
    expect(model.panes.value).not.toBe(first);
    expect(model.sessions.value).toBe(order);
    expect(redrawn).toHaveBeenCalledOnce();
    // Said again, nothing changes.
    const now = model.panes.value;
    tell(model, 1, { case: "status", value: { program: "vim" } });
    tell(model, 1, { case: "title", value: "t" });
    expect(model.panes.value).toBe(now);
    stop();
  });

  it("gives each pane a signal of its own", () => {
    const model = host();
    const early = model.pane(2);
    effect(() => void early.value);
    effect(() => void model.pane(1).value);
    expect(early.value).toBeUndefined();
    listed(model, [1]);
    tell(model, 2, { case: "created", value: info(2) });
    expect(early.value).toBe(model.panes.value.get(2));
    expect(model.pane(1).value).toBe(model.panes.value.get(1));
    tell(model, 2, { case: "exited", value: 0 });
    expect(early.value).toBeUndefined();
    listed(model, [2]);
    expect([early.value?.pane, model.pane(1).value]).toEqual([2, undefined]);
  });

  it("recomputes one session of 60 for one event or look", () => {
    const model = host();
    const ids60 = Array.from({ length: 60 }, (_, i) => i + 1);
    listed(model, ids60);
    const seen = new Seen({ key: signal(""), panes: model.panes });
    let computed_ = 0;
    const drawn = vi.fn();
    const stops = model.sessions.value.map((s) => {
      const view = steady(() => (computed_++, sessionView(s, (id) => model.pane(id).value, (id) => seen.at(id), "ann")));
      return effect(() => void drawn(view.value));
    });
    const count = (what: () => void) => {
      computed_ = 0;
      drawn.mockClear();
      what();
      return [computed_, drawn.mock.calls.length];
    };
    expect(count(() => tell(model, 7, { case: "status", value: { attention: { atMs: 5n } } }))).toEqual([1, 1]);
    expect(count(() => seen.look(7))).toEqual([1, 1]);
    // Nothing that shows has changed.
    expect(count(() => tell(model, 7, { case: "asksSecret", value: false }))).toEqual([0, 0]);
    expect(count(() => tell(model, 7, { case: "status", value: { fullScreen: true } }))).toEqual([1, 0]);
    stops.forEach((stop) => stop());
  });

  it("names a pane by version 3 before its first status", () => {
    const model = host();
    listed(model, []);
    tell(model, 1, { case: "created", value: { ...info(1), name: "vim" } });
    model.listed(reply({ panes: [...model.panes.value.values(), { ...info(2), name: "build" }] }), "abc", 3);
    expect([1, 2].map((id) => paneView(model.pane(id).value!, undefined, "ann").name)).toEqual(["shell", "shell"]);
  });

  it("waits for the list before it takes events", () => {
    const model = host();
    tell(model, 1, { case: "created", value: info(1) });
    tell(model, 0, { case: "session", value: session(1, 1) });
    expect([model.panes.value.size, model.sessions.value.length]).toEqual([0, 0]);
  });

  it("keeps the size of a pane", () => {
    const model = host();
    listed(model, [1]);
    tell(model, 1, { case: "resized", value: { cols: 100, rows: 30 } });
    expect(model.pane(1).value).toMatchObject({ cols: 100, rows: 30 });
  });

  it("forgets the host when cleared", () => {
    const model = host();
    listed(model, [1, 2]);
    const one = model.pane(1);
    effect(() => void one.value);
    tell(model, 0, { case: "order", value: { sessions: [2, 1] } });
    model.clear();
    expect([model.sessions.value, model.panes.value.size, one.value]).toEqual([[], 0, undefined]);
    expect([model.layouts.value, model.key.value]).toEqual([false, ""]);
    tell(model, 3, { case: "created", value: info(3) });
    expect(model.panes.value.size).toBe(0);
    listed(model, [1, 2]);
    expect([ids(model), one.value?.pane]).toEqual([[1, 2], 1]);
  });

  it("keeps what is the same when listed again after a reconnect", () => {
    const model = host();
    listed(model, [1, 2]);
    const [panes, sessions] = [model.panes.value, model.sessions.value];
    listed(model, [1, 2]);
    expect(model.panes.value).toBe(panes);
    expect(model.sessions.value).toBe(sessions);
    listed(model, [2, 3]);
    expect(made(model.sessions.value)).toEqual([[2, [2]], [3, [3]]]);
    expect(model.sessions.value[0]).toBe(sessions[1]);
    expect(model.panes.value.get(2)).toBe(panes.get(2));
  });

  it("says where a pane is as its session does", () => {
    const model = host();
    listed(model, [1, 2]);
    const where = () => [...model.panes.value.values()].map((p) => [p.pane, p.session, p.tab]);
    tell(model, 0, { case: "session", value: { session: 9, tabs: [{ tab: 8, root: leaf(1) }, { tab: 7, root: leaf(3) }] } });
    expect(where()[0]).toEqual([1, 9, 8]);
    expect(model.pane(1).value!.session).toBe(9);
    // Created after its session was told, by what may be an older word.
    tell(model, 3, { case: "created", value: { ...info(3), session: 3, tab: 3 } });
    expect(where()[2]).toEqual([3, 9, 7]);
  });

  it("drops the signals of panes a List leaves out, unless something reads them", () => {
    const model = host();
    listed(model, [1, 2]);
    const [read, unread] = [model.pane(1), model.pane(2)];
    const drawn: (number | undefined)[] = [];
    const stop = effect(() => void drawn.push(read.value?.pane));
    listed(model, []);
    expect(model.pane(1)).toBe(read);
    expect(model.pane(2)).not.toBe(unread);
    listed(model, [1]);
    expect(drawn).toEqual([1, undefined, 1]);
    stop();
  });

  it("drops the signal of a pane that has exited, unless something reads it", () => {
    const model = host();
    listed(model, [1, 2, 3]);
    const [closed, read] = [model.pane(2), model.pane(3)];
    const stop = effect(() => void read.value);
    tell(model, 2, { case: "exited", value: 0 });
    tell(model, 3, { case: "exited", value: 0 });
    // Numbers are not used again: one signal kept for each would only add up.
    expect(model.pane(2)).not.toBe(closed);
    expect(model.pane(3)).toBe(read);
    expect(read.value).toBeUndefined();
    stop();
  });

  it("tells the host's time whatever the local clock says", () => {
    let local = 500;
    vi.spyOn(performance, "now").mockImplementation(() => local);
    vi.spyOn(Date, "now").mockReturnValue(5);
    const model = host();
    listed(model, [1], undefined, 1_000_000n);
    local += 2_000;
    expect(model.clock()).toBe(1_002_000);
    // What a status says of the time does not move the clock.
    tell(model, 1, { case: "status", value: { attention: { atMs: 9_000_000n } } });
    expect(model.clock()).toBe(1_002_000);
  });
});

it("makes a session of each pane below version 3", () => {
  const model = host();
  model.listed(reply({ panes: [info(4), info(5)] }), "", 2);
  expect([model.key.value, model.layouts.value]).toEqual(["", false]);
  expect(made(model.sessions.value)).toEqual([[4, [4]], [5, [5]]]);
  const fourth = model.sessions.value[0];
  tell(model, 6, { case: "created", value: info(6) });
  tell(model, 5, { case: "exited", value: 0 });
  expect(made(model.sessions.value)).toEqual([[4, [4]], [6, [6]]]);
  expect(model.sessions.value[0]).toBe(fourth);
});
