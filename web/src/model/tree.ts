// Where the panes of a tab's tree are, as fractions of its area.
import { panesOf } from "./status.ts";
import type { Node } from "../gen/foo_pb.ts";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Between the children `index` and `index + 1` of a split. */
export interface Gap {
  split: number;
  index: number;
  down: boolean;
  rect: Rect;
  /** How much of the area the split covers along its direction. */
  span: number;
  /**
   * For `SetWeights`, which takes a weight for every child of the full tree:
   * those weights, the places among them of the two children this gap parts,
   * and the sum of the weights of the children drawn, which `span` holds.
   */
  weights: number[];
  sides: [number, number];
  total: number;
}

/** `root` is what is drawn of the tab's tree, `full`. */
export function layout(root: Node, full = root): { panes: Map<number, Rect>; gaps: Gap[] } {
  const panes = new Map<number, Rect>();
  const gaps: Gap[] = [];
  const walk = ({ kind }: Node, rect: Rect) => {
    if (kind.case === "pane") return void panes.set(kind.value, rect);
    if (kind.case !== "split") return;
    const { split, down, children } = kind.value;
    const span = down ? rect.h : rect.w;
    const total = children.reduce((sum, child) => sum + (child.weight || 1), 0);
    const whole = find(full, split);
    const weights = whole.map((child) => child.weight || 1);
    const places = children.map((child) => whole.findIndex((other) => panesOf(other).includes(panesOf(child)[0]!)));
    let before = 0;
    children.forEach((child, i) => {
      const at = (down ? rect.y : rect.x) + (span * before) / total;
      before += child.weight || 1;
      const size = (span * (child.weight || 1)) / total;
      const sides: [number, number] = [places[i - 1]!, places[i]!];
      // A child that only this page still draws has no place, and no weight to set.
      if (i && sides[0] >= 0 && sides[1] >= 0) {
        const line = down ? { ...rect, y: at, h: 0 } : { ...rect, x: at, w: 0 };
        gaps.push({ split, index: i - 1, down, rect: line, span, weights, sides, total });
      }
      walk(child, down ? { ...rect, y: at, h: size } : { ...rect, x: at, w: size });
    });
  };
  walk(root, { x: 0, y: 0, w: 1, h: 1 });
  return { panes, gaps };
}

/** The children of the split numbered `split`; none if the tree has it not. */
function find({ kind }: Node, split: number): Node[] {
  if (kind.case !== "split") return [];
  if (kind.value.split === split) return kind.value.children;
  for (const child of kind.value.children) {
    const found = find(child, split);
    if (found.length) return found;
  }
  return [];
}

/** The tree without the panes that `keeps` refuses; the same node if it keeps all. */
export function prune(node: Node, keeps: (pane: number) => boolean): Node | undefined {
  const { kind } = node;
  if (kind.case !== "split") return kind.case === "pane" && keeps(kind.value) ? node : undefined;
  const children = kind.value.children.flatMap((child) => prune(child, keeps) ?? []);
  if (children.length === kind.value.children.length && children.every((child, i) => child === kind.value.children[i])) return node;
  if (children.length < 2) return children[0] && { ...children[0], weight: node.weight };
  return { ...node, kind: { case: "split", value: { ...kind.value, children } } };
}

const NEAR = 1e-9;

/** The pane next to `pane` on one side; of several the first in `recent`. */
export function neighbour(
  root: Node,
  pane: number,
  way: "left" | "right" | "up" | "down",
  recent: readonly number[],
): number | undefined {
  const { panes } = layout(root);
  const from = panes.get(pane);
  if (!from) return;
  const across = way === "left" || way === "right";
  const rank = (id: number) => (recent.includes(id) ? recent.indexOf(id) : recent.length);
  return [...panes]
    .filter(([, to]) => {
      const edge = {
        left: to.x + to.w - from.x,
        right: to.x - from.x - from.w,
        up: to.y + to.h - from.y,
        down: to.y - from.y - from.h,
      }[way];
      const overlap = across
        ? Math.min(from.y + from.h, to.y + to.h) - Math.max(from.y, to.y)
        : Math.min(from.x + from.w, to.x + to.w) - Math.max(from.x, to.x);
      return Math.abs(edge) < NEAR && overlap > NEAR;
    })
    .map(([id]) => id)
    .sort((a, b) => rank(a) - rank(b))[0];
}
