// @vitest-environment happy-dom
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { effect, signal } from "@preact/signals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent_State, EventSchema, ListReplySchema, type PaneInfo, PaneInfoSchema, type PaneStatusSchema } from "../gen/foo_pb.ts";
import { HostModel } from "./host.ts";
import { Seen } from "./seen.ts";
import { paneView } from "./status.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

type Status = MessageInitShape<typeof PaneStatusSchema>;
const rang = (atMs: number): Status => ({ attention: { atMs: BigInt(atMs) } });
const info = (pane: number, status: object = rang(pane)) =>
  create(PaneInfoSchema, { pane, name: "shell", status } as MessageInitShape<typeof PaneInfoSchema>);
const panes = (...list: PaneInfo[]) => signal(new Map(list.map((p) => [p.pane, p])));
const saved = (key = "h.a") => JSON.parse(localStorage.getItem(`foo.seen.${key}`)!) as Record<string, object>;
/** What the other window's write is to this one. */
const stored = (key = "h.a") => dispatchEvent(new StorageEvent("storage", { key: `foo.seen.${key}` }));

/** A window on a host with one pane. */
function window_(status: object = rang(5_000)) {
  const model = new HostModel(() => "h");
  const list = (status: object, nowMs = 1n) =>
    model.listed(create(ListReplySchema, { panes: [info(1, status)], nowMs }), "a", 3);
  list(status);
  const seen = new Seen(model);
  const tell = (status: Status) => model.event(create(EventSchema, { pane: 1, kind: { case: "status", value: status } }));
  const state = () => paneView(model.pane(1).value!, seen.at(1), "ann").state;
  return { model, seen, list, tell, state };
}

describe("what was looked at, whatever the clock does", () => {
  it("a bell after a step back, with the connection up", () => {
    const { seen, tell, state } = window_();
    expect(state()).toBe("needs");
    seen.look(1);
    expect(state()).toBe("idle");
    tell(rang(1_400));
    expect(state()).toBe("needs");
  });

  it("a bell between the step and a List, and after a reload", () => {
    const first = window_();
    first.seen.look(1);
    first.list(rang(1_400), 1_500n);
    expect(first.state()).toBe("needs");
    const again = window_(rang(1_400));
    expect(again.state()).toBe("needs");
    again.seen.look(1);
    expect(window_(rang(1_400)).state()).toBe("idle");
  });

  it("a step forward and back", () => {
    const { seen, tell, state } = window_();
    for (const at of [3_605_000, 6_000]) {
      seen.look(1);
      tell(rang(at));
      expect(state()).toBe("needs");
    }
  });

  it("the same agent waiting again", () => {
    const waiting = (atMs: bigint): Status => ({ agent: { state: Agent_State.WAITING, atMs } });
    const { seen, tell, state } = window_(waiting(10n));
    seen.look(1);
    expect(state()).toBe("idle");
    tell(waiting(11n));
    expect(state()).toBe("needs");
  });

  it("another command that ended at the same time", () => {
    const ran = (number: number): Status => ({ command: { startedMs: 1n, endedMs: 20_000n, number } });
    const { seen, tell, state } = window_(ran(1));
    seen.look(1);
    expect(state()).toBe("idle");
    tell(ran(2));
    expect(state()).toBe("done");
  });
});

describe("two windows", () => {
  it("one looking makes it quiet in the other", () => {
    const [one, two] = [window_(), window_()];
    const drawn: string[] = [];
    const stop = effect(() => void drawn.push(two.state()));
    one.seen.look(1);
    stored();
    expect(drawn).toEqual(["needs", "idle"]);
    stop();
  });

  it("a stale one writes only the pane it looks at", () => {
    const known = () => panes(info(1), info(2), info(3));
    const [one, stale] = [0, 0].map(() => ({ key: signal("h.a"), panes: known() }));
    const a = new Seen(one!);
    const b = new Seen(stale!);
    a.look(1);
    b.look(2);
    stored();
    // A bell in pane 1 that only the first window knows of, and is looked at there.
    one!.panes.value = new Map(one!.panes.value).set(1, info(1, rang(9)));
    a.look(1);
    b.look(3);
    expect(saved()).toEqual({ 1: { attention: 9 }, 2: { attention: 2 }, 3: { attention: 3 } });
    expect(b.at(1)).toEqual({ attention: 9 });
  });
});

it("keeps the look while it is the same", () => {
  const seen = new Seen({ key: signal("h.a"), panes: panes(info(1)) });
  seen.look(1);
  const look = seen.at(1);
  seen.look(1);
  stored();
  expect(seen.at(1)).toBe(look);
});

it("starts clean with another instance, and drops the old one", () => {
  const key = signal("h.a");
  const seen = new Seen({ key, panes: panes(info(1)) });
  seen.look(1);
  localStorage.setItem("foo.seen.other.z", "{}");
  key.value = "h.b";
  expect(seen.at(1)).toBeUndefined();
  expect(localStorage.getItem("foo.seen.h.a")).toBeNull();
  expect(localStorage.getItem("foo.seen.other.z")).toBe("{}");
});

it("drops panes that are gone, but none it may not have heard of, and keeps at most 256", () => {
  const known = panes(info(1), info(2), info(3));
  const seen = new Seen({ key: signal("h.a"), panes: known });
  for (const pane of [1, 2, 3]) seen.look(pane);
  localStorage.setItem("foo.seen.h.a", JSON.stringify({ ...saved(), 9: { attention: 9 } }));
  known.value = new Map([...known.value].filter(([id]) => id !== 2));
  seen.look(1);
  known.value = new Map(known.value).set(1, info(1, rang(100)));
  seen.look(1);
  expect(Object.keys(saved())).toEqual(["1", "3", "9"]);

  const many = panes(...Array.from({ length: 300 }, (_, i) => info(i + 1)));
  const all = new Seen({ key: signal("h.b"), panes: many });
  for (let pane = 1; pane <= 300; pane++) all.look(pane);
  expect(Object.keys(saved("h.b"))).toHaveLength(256);
  expect([all.at(44), all.at(45)]).toEqual([undefined, { attention: 45 }]);
});

it("keeps it in memory while the host is not known, or storage refuses", () => {
  const known = panes(info(1), info(2));
  const unknown = new Seen({ key: signal(""), panes: known });
  unknown.look(1);
  expect([unknown.at(1), localStorage.length]).toEqual([{ attention: 1 }, 0]);

  const refuse = () => {
    throw new Error("no");
  };
  for (const storage of [
    { getItem: refuse, setItem: refuse },
    { getItem: () => null, setItem: refuse },
  ]) {
    vi.stubGlobal("localStorage", { ...storage, removeItem: refuse });
    const seen = new Seen({ key: signal("h.a"), panes: known });
    seen.look(1);
    seen.look(2);
    expect([seen.at(1), seen.at(2)]).toEqual([{ attention: 1 }, { attention: 2 }]);
  }
});

it("ignores what is spoilt, and what was saved as a time", () => {
  for (const spoilt of ["{", "null", "3", '{"1":"x"}', '{"1":5000}', '{"1":null}']) {
    localStorage.setItem("foo.seen.h.a", spoilt);
    expect(new Seen({ key: signal("h.a"), panes: panes() }).at(1), spoilt).toBeUndefined();
  }
});

it("drops the signals of panes that are gone, unless something reads them", () => {
  const known = panes(info(1), info(2));
  const seen = new Seen({ key: signal("h.a"), panes: known });
  seen.look(1);
  seen.look(2);
  const drawn: unknown[] = [];
  const stop = effect(() => void drawn.push(seen.at(1)));
  known.value = new Map();
  seen.look(1);
  expect(drawn).toHaveLength(1);
  stop();
});
