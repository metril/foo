import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { NodeSchema } from "../gen/foo_pb.ts";
import { panesOf } from "./status.ts";
import { beside, border, layout, moved, neighbour, prune, restored, shifted, smallest, swap } from "./tree.ts";

type Init = MessageInitShape<typeof NodeSchema>;
const pane = (id: number, weight = 1): Init => ({ weight, kind: { case: "pane", value: id } });
const split = (id: number, down: boolean, children: Init[], weight = 1): Init => ({
  weight,
  kind: { case: "split", value: { split: id, down, children } },
});
const node = (init: Init) => create(NodeSchema, init);
const rects = (init: Init) => Object.fromEntries(layout(node(init)).panes);

it("places panes by their weights, nested", () => {
  expect(rects(pane(1))).toEqual({ 1: { x: 0, y: 0, w: 1, h: 1 } });
  expect(rects(split(9, false, [pane(1, 3), split(8, true, [pane(2), pane(3)])]))).toEqual({
    1: { x: 0, y: 0, w: 0.75, h: 1 },
    2: { x: 0.75, y: 0, w: 0.25, h: 0.5 },
    3: { x: 0.75, y: 0.5, w: 0.25, h: 0.5 },
  });
});

it("says where the gaps are, and how much each split spans", () => {
  const { gaps } = layout(node(split(9, false, [pane(1), split(8, true, [pane(2), pane(3), pane(4, 2)])])));
  expect(gaps).toMatchObject([
    { split: 9, index: 0, down: false, rect: { x: 0.5, y: 0, w: 0, h: 1 }, span: 1 },
    { split: 8, index: 0, down: true, rect: { x: 0.5, y: 0.25, w: 0.5, h: 0 }, span: 1 },
    { split: 8, index: 1, down: true, rect: { x: 0.5, y: 0.5, w: 0.5, h: 0 }, span: 1 },
  ]);
});

it("finds the neighbour on a side, the most recently used of several", () => {
  const root = node(split(9, false, [pane(1), split(8, true, [pane(2), pane(3)])]));
  expect(neighbour(root, 1, "right", [])).toBe(2);
  expect(neighbour(root, 1, "right", [3, 2])).toBe(3);
  expect(neighbour(root, 3, "left", [])).toBe(1);
  expect(neighbour(root, 3, "up", [])).toBe(2);
  expect(neighbour(root, 2, "down", [])).toBe(3);
  expect(neighbour(root, 1, "left", [])).toBeUndefined();
  expect(neighbour(root, 2, "up", [])).toBeUndefined();
  expect(neighbour(root, 7, "up", [])).toBeUndefined();
});

it("leaves out panes, giving their space to their siblings", () => {
  const root = node(split(9, false, [pane(1, 3), split(8, true, [pane(2), pane(3)], 2)]));
  const without = (id: number) => prune(root, (p) => p !== id)!;
  expect(prune(root, () => true)).toBe(root);
  expect(prune(root, () => false)).toBeUndefined();
  expect(panesOf(without(1))).toEqual([2, 3]);
  // The one left takes its split's place, and its weight.
  expect(without(2)).toMatchObject({ kind: { value: { children: [{}, { weight: 2, kind: { case: "pane", value: 3 } }] } } });
});

it("names each gap's sides and weights in the full tree, when a child is left out", () => {
  const full = create(NodeSchema, split(7, false, [pane(1, 2), pane(2, 3), pane(3)]));
  const drawn = prune(full, (id) => id !== 2)!;
  expect(layout(drawn, full).gaps).toMatchObject([{ split: 7, sides: [0, 2], weights: [2, 3, 1], total: 3 }]);
});

const shape = (root: ReturnType<typeof node>): unknown =>
  root.kind.case === "split" ? [root.kind.value.down ? "down" : "across", ...root.kind.value.children.map(shape)] : root.kind.value;

it("moves a pane as the server does", () => {
  const root = node(split(9, false, [pane(1, 5000), split(8, true, [pane(2, 5000), pane(3, 5000)], 5000)]));
  // Beside one of a split of the same direction, it joins it.
  expect(shape(moved(root, { pane: 1, beside: 2, down: true, before: true })!)).toEqual(["down", 1, 2, 3]);
  // The one left over takes its parent's place, which the split it was in may then join.
  expect(shape(moved(root, { pane: 3, beside: 1, down: false, before: false })!)).toEqual(["across", 1, 3, 2]);
  const halves = moved(root, { pane: 2, beside: 1, down: true, before: false })!;
  expect(shape(halves)).toEqual(["across", ["down", 1, 2], 3]);
  expect(moved(root, { pane: 1, beside: 1, down: true, before: false })).toBeUndefined();
  expect(moved(root, { pane: 1, beside: 7, down: true, before: false })).toBeUndefined();
});

it.each([
  ["of two", split(9, false, [pane(1), pane(2)]), 1, 2, 1],
  ["at the ends of three", split(9, true, [pane(1), pane(2), pane(3)]), 1, 3, 2],
  ["of a grid, across its halves", split(9, false, [split(8, true, [pane(1), pane(2)]), split(7, true, [pane(3), pane(4)])]), 2, 3, 2],
  ["with one nested", split(9, false, [pane(1), split(8, true, [pane(2), pane(3)])]), 1, 2, 2],
])("swaps two panes %s in the moves the server has", (_, init, a, b, most) => {
  const root = node(init);
  const moves = swap(root, a, b)!;
  expect(moves.length).toBeLessThanOrEqual(most);
  const after = moves.reduce((tree, move) => moved(tree, move)!, root);
  const swapped = (id: number) => (id === a ? b : id === b ? a : id);
  expect(shape(after)).toEqual(JSON.parse(JSON.stringify(shape(root)), (_, v) => (typeof v === "number" ? swapped(v) : v)));
});

it("has no swap for what the server cannot be asked", () => {
  expect(swap(node(pane(1)), 1, 1)).toBeUndefined();
});

it("says which weights bring a swapped layout back to its sizes", () => {
  const before = node(split(9, false, [pane(1, 7000), pane(2, 3000)]));
  const after = node(split(12, false, [pane(2, 5000), pane(1, 5000)]));
  expect(restored(before, after, 1, 2)).toEqual([{ split: 12, weights: [7000, 3000] }]);
  expect(restored(before, node(split(12, false, [pane(2, 7000), pane(1, 3000)])), 1, 2)).toEqual([]);
});

it("moves the border of a pane along one direction, and no pane under its smallest", () => {
  const root = node(split(9, false, [pane(1), split(8, true, [pane(2), pane(3)]), pane(4)]));
  expect(border(root, 2, false)).toMatchObject({ split: 9, index: 1 });
  expect(border(root, 3, true)).toMatchObject({ split: 8, index: 0 });
  expect(border(root, 4, false)).toMatchObject({ split: 9, index: 1 });
  expect(border(root, 1, true)).toBeUndefined();

  // The weights of a split of 300 px, moved by 30 px and beyond what is allowed.
  expect(shifted([1, 1, 1], 0, 30 / 300, [0.1, 0.1])).toEqual([4333, 2333, 3333]);
  expect(shifted([5000, 5000], 0, 0.9, [0.1, 0.2])).toEqual([8000, 2000]);
  expect(shifted([5000, 5000], 0, -0.9, [0.1, 0.2])).toEqual([1000, 9000]);
  // Already under it, as a small window leaves them, it does not grow smaller still.
  expect(shifted([500, 9500], 0, -0.01, [0.1, 0.2])).toEqual([500, 9500]);
});

it("needs room for every pane of a side", () => {
  const leaf = { w: 88, h: 56 };
  expect(smallest(node(pane(1)), false, leaf)).toBe(88);
  expect(smallest(node(split(9, false, [pane(1), pane(2, 3)])), false, leaf)).toBe(352);
  expect(smallest(node(split(9, true, [pane(1), pane(2, 3)])), false, leaf)).toBe(88);
});

it("finds the neighbour round the end", () => {
  const { panes } = layout(node(split(9, false, [pane(1), split(8, true, [pane(2), pane(3)])])));
  expect(beside(panes, 1, "left", [3])).toBe(3);
  expect(beside(panes, 2, "up", [])).toBe(3);
  expect(beside(panes, 1, "up", [])).toBeUndefined();
});
