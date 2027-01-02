import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { ListReplySchema, type PaneInfo } from "../gen/foo_pb.ts";
import { HostModel } from "./host.ts";
import { hits, keyOf, matches, needing, nextNeeding } from "./rank.ts";

const leaf = (id: number) => ({ weight: 1, kind: { case: "pane" as const, value: id } });
const across = (ids: number[]) =>
  ids.length === 1 ? leaf(ids[0]!) : { weight: 1, kind: { case: "split" as const, value: { split: 900 + ids[0]!, children: ids.map(leaf) } } };

interface Told {
  program?: string;
  cwd?: string;
  rang?: boolean;
  secret?: boolean;
}

/** Each session is its tabs, each tab its panes; it takes its first pane's number. */
function host(sessions: number[][][], names: Record<number, string> = {}, told: Record<number, Told> = {}) {
  const model = new HostModel(() => "h");
  const panes = sessions.flat(2).map((pane) => {
    const { program = "bash", cwd = "/home/ann", rang, secret } = told[pane] ?? {};
    return { pane, name: "shell", title: "", cwd, asksSecret: !!secret, status: { program, ...(rang && { attention: { atMs: 5n } }) } } as unknown as PaneInfo;
  });
  const list = sessions.map((tabs) => ({ session: tabs[0]![0]!, name: names[tabs[0]![0]!] ?? "", tabs: tabs.map((p) => ({ tab: p[0]!, root: across(p) })) }));
  model.listed(create(ListReplySchema, { panes, sessions: list }), "i", 3, "/home/ann");
  return model;
}

const view = { seen: () => undefined };
const found = (model: HostModel, query = "", recent: number[] = [], sessions = false) =>
  hits(model, query, recent, { ...view, sessions }).map(keyOf);

it("matches every word, whatever its case and accents", () => {
  expect(matches("REPORT  cafe", "Café quarterly report")).toBe(true);
  expect(matches("Café", "cafe")).toBe(true);
  expect(matches("report monday", "report")).toBe(false);
  expect(matches("  ", "anything")).toBe(true);
});

it("lists what needs you first, a password above all, then the latest used, and the current pane last", () => {
  const model = host([[[1]], [[2]], [[3]], [[4]], [[5]]], {}, { 4: { rang: true }, 5: { secret: true } });
  expect(found(model, "", [1, 3])).toEqual(["s5", "s4", "s3", "s2", "s1"]);
  // The current one is last although it asks.
  expect(found(model, "", [4, 2])).toEqual(["s5", "s2", "s1", "s3", "s4"]);
});

it("lists a session's tabs and panes under it, the current one at the end", () => {
  const model = host([[[1, 2], [3]], [[4, 5]], [[6]]]);
  expect(found(model, "", [1])).toEqual(["s4", "p4", "p5", "s6", "s1", "t3", "t1", "p2", "p1"]);
  expect(found(model, "", [1], true)).toEqual(["s4", "s6", "s1"]);
});

it("finds by name, folder and state", () => {
  const model = host([[[1]], [[2, 3]]], { 1: "Orders", 2: "Deploy" }, { 1: { cwd: "/home/ann/work/api" }, 3: { program: "htop", rang: true } });
  expect(found(model, "orders")).toEqual(["s1"]);
  expect(found(model, "work/api")).toEqual(["s1"]);
  expect(found(model, "needs you")).toEqual(["s2", "p3"]);
  expect(found(model, "deploy htop")).toEqual(["p3"]);
  expect(found(model, "zebra")).toEqual([]);
});

it("counts the sessions that need you and walks their panes in the list's order, round", () => {
  const model = host([[[1]], [[2, 3]], [[4]]], {}, { 1: { rang: true }, 3: { rang: true }, 2: { rang: true } });
  expect(needing(model, view.seen).value).toBe(2);
  const next = (from: number) => nextNeeding(model, view.seen, from)?.pane;
  expect([next(0), next(1), next(2), next(3), next(4)]).toEqual([1, 2, 3, 1, 1]);
  expect(nextNeeding(host([[[1]]]), view.seen, 1)).toBeUndefined();
});

/** Work of a fixed size and of the same kind, which says how fast the machine is just now. */
const plain = () =>
  Array.from({ length: 3000 }, (_, i) => ({ text: `Session ${(i * 7919) % 3000}\n~/Work/api\nBash` }))
    .filter(({ text }) => text.toLowerCase().includes("work"))
    .sort((a, b) => (a.text < b.text ? -1 : 1)).length;

const timed = (work: () => unknown) => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

// The goal is 2 ms. A slow or busy machine does not decide: the time is held
// against that of the plain work, measured by turns with it. It has been 0.8 to
// 1.0 of that, idle and very busy; three times slower is 2.5 or more.
it("ranks and matches 500 panes in the time the machine takes for the goal of 2 ms", () => {
  const model = host(Array.from({ length: 125 }, (_, i) => [[i * 4 + 1, i * 4 + 2], [i * 4 + 3, i * 4 + 4]]));
  const recent = [7, 300, 12];
  expect(found(model, "bash", recent).length).toBe(875);
  // The best of several of each: what the machine can do, without its pauses.
  const times = Array.from({ length: 200 }, () => [timed(() => hits(model, "bash ~", recent, view)), timed(plain)] as const);
  const [ranking, base] = [0, 1].map((i) => Math.min(...times.map((t) => t[i]!)));
  expect(ranking! / base!).toBeLessThan(1.6);
});

it("puts what the name alone matches first: an exact one, then one that begins so, then the rest", () => {
  const model = host([[[1]], [[2]], [[3]], [[4]]], { 1: "web", 2: "old api", 3: "api tests", 4: "api" }, { 1: { cwd: "/home/ann/api-docs" } });
  // Used in the order 1, 2, 3, and the current one last: words outrank both.
  expect(found(model, "API", [4, 1, 2, 3])).toEqual(["s4", "s3", "s2", "s1"]);
  expect(found(model, "", [4, 1, 2, 3])).toEqual(["s1", "s2", "s3", "s4"]);
  // Within a rank the order stands.
  expect(found(model, "a", [4, 1, 2, 3])).toEqual(["s3", "s4", "s2", "s1"]);
});
