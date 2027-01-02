// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PaneInfo } from "../gen/foo_pb.ts";
import { Seen } from "./seen.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

const panes = (...ids: number[]) => signal(new Map(ids.map((pane) => [pane, { pane } as PaneInfo])));
const window_ = (key = signal("h.a"), known = panes(1, 2, 3), listedAt = signal<{ now: number } | undefined>(undefined)) =>
  new Seen({ key, panes: known, listedAt });
const saved = (key = "h.a") => JSON.parse(localStorage.getItem(`foo.seen.${key}`)!) as Record<string, number>;
/** What the other window's write is to this one. */
const stored = (key: string) => dispatchEvent(new StorageEvent("storage", { key: `foo.seen.${key}` }));

it("remembers the latest look, across reloads", () => {
  const seen = window_();
  expect(seen.at(1)).toBe(0);
  seen.look(1, 20);
  seen.look(1, 10);
  expect(seen.at(1)).toBe(20);
  expect(window_().at(1)).toBe(20);
});

it("is shared between windows, and neither undoes the other", () => {
  const [one, two] = [window_(), window_()];
  one.look(1, 10);
  two.look(2, 20);
  stored("h.a");
  expect([one.at(1), one.at(2), two.at(1), two.at(2)]).toEqual([10, 20, 10, 20]);
  expect(saved()).toEqual({ 1: 10, 2: 20 });
});

it("starts clean with another instance, and drops the old one", () => {
  const key = signal("h.a");
  const seen = window_(key);
  seen.look(1, 10);
  localStorage.setItem("foo.seen.other.z", "{}");
  key.value = "h.b";
  expect(seen.at(1)).toBe(0);
  expect(localStorage.getItem("foo.seen.h.a")).toBeNull();
  expect(localStorage.getItem("foo.seen.other.z")).toBe("{}");
});

it("takes no look to be later than the host's clock", () => {
  window_().look(1, 5_000);
  const listedAt = signal<{ now: number } | undefined>(undefined);
  const seen = window_(signal("h.a"), panes(1, 2), listedAt);
  seen.look(2, 400);
  listedAt.value = { now: 1_000 };
  expect([seen.at(1), seen.at(2), saved()]).toEqual([1_000, 400, { 1: 1_000, 2: 400 }]);
  // The clock went back while this window was open.
  listedAt.value = { now: 300 };
  expect([seen.at(1), seen.at(2), saved()]).toEqual([300, 300, { 1: 300, 2: 300 }]);
});

it("drops panes that are gone and keeps at most 256", () => {
  const known = panes(1, 2);
  const seen = window_(signal("h.a"), known);
  seen.look(1, 10);
  seen.look(2, 20);
  known.value = new Map([[2, {} as PaneInfo]]);
  seen.look(2, 30);
  expect(saved()).toEqual({ 2: 30 });
  const many = window_(signal("h.b"), panes());
  for (let pane = 1; pane <= 300; pane++) many.look(pane, pane);
  expect(Object.keys(saved("h.b"))).toHaveLength(256);
  expect([many.at(44), many.at(45)]).toEqual([0, 45]);
});

it("keeps it in memory while the host is not known, or storage refuses", () => {
  const unknown = window_(signal(""));
  unknown.look(1, 10);
  expect([unknown.at(1), localStorage.length]).toEqual([10, 0]);

  const refuse = () => {
    throw new Error("no");
  };
  vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse, removeItem: refuse });
  const seen = window_();
  seen.look(1, 10);
  expect(seen.at(1)).toBe(10);
});

it("ignores what is spoilt", () => {
  for (const spoilt of ["{", "null", "3", '{"1":"x"}']) {
    localStorage.setItem("foo.seen.h.a", spoilt);
    expect(window_().at(1), spoilt).toBe(0);
  }
});
