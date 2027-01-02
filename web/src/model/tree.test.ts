import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { NodeSchema } from "../gen/foo_pb.ts";
import { panesOf } from "./status.ts";
import { layout, neighbour, prune } from "./tree.ts";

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
