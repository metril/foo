// Where the panes of a tab's tree are, as fractions of its area.
import { clone, create } from "@bufbuild/protobuf";
import { panesOf } from "./status.ts";
import { type Node, NodeSchema, SplitSchema } from "../gen/foo_pb.ts";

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
export function find({ kind }: Node, split: number): Node[] {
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
export function neighbour(root: Node, pane: number, way: Way, recent: readonly number[]): number | undefined {
  return adjacent(layout(root).panes, pane, way, recent, false);
}

/** `round`: from the other end of the area instead. */
function adjacent(
  panes: ReadonlyMap<number, Rect>,
  pane: number,
  way: Way,
  recent: readonly number[],
  round: boolean,
): number | undefined {
  const at = panes.get(pane);
  if (!at) return;
  const across = way === "left" || way === "right";
  const from = !round
    ? at
    : across
      ? { ...at, x: way === "right" ? 0 : 1, w: 0 }
      : { ...at, y: way === "down" ? 0 : 1, h: 0 };
  const rank = (id: number) => (recent.includes(id) ? recent.indexOf(id) : recent.length);
  return [...panes]
    .filter(([id, to]) => {
      const edge = {
        left: to.x + to.w - from.x,
        right: to.x - from.x - from.w,
        up: to.y + to.h - from.y,
        down: to.y - from.y - from.h,
      }[way];
      const overlap = across
        ? Math.min(from.y + from.h, to.y + to.h) - Math.max(from.y, to.y)
        : Math.min(from.x + from.w, to.x + to.w) - Math.max(from.x, to.x);
      return id !== pane && Math.abs(edge) < NEAR && overlap > NEAR;
    })
    .map(([id]) => id)
    .sort((a, b) => rank(a) - rank(b))[0];
}

type Way = "left" | "right" | "up" | "down";

/** The pane on one side of `pane`, or else round at the other end. */
export function beside(panes: ReadonlyMap<number, Rect>, pane: number, way: Way, recent: readonly number[]): number | undefined {
  return adjacent(panes, pane, way, recent, false) ?? adjacent(panes, pane, way, recent, true);
}

/** A `Place` of one pane beside another. */
export interface Move {
  pane: number;
  beside: number;
  down: boolean;
  before: boolean;
}

const half = (weight: number) => create(NodeSchema, { weight, kind: { case: "pane", value: 0 } });

/** As the server takes a pane out: what is left of a split takes its place. */
function take(node: Node, pane: number): void {
  if (node.kind.case !== "split") return;
  const { down, children } = node.kind.value;
  const i = children.findIndex((child) => panesOf(child).includes(pane));
  if (i < 0) return;
  const child = children[i]!;
  if (child.kind.case !== "pane") {
    take(child, pane);
    // What is left there may now run the same way as this split.
    const after = child.kind as Node["kind"];
    if (after.case === "split" && after.value.down === down) {
      const total = after.value.children.reduce((sum, c) => sum + c.weight, 0) || 1;
      for (const c of after.value.children) c.weight = Math.max(1, Math.round((child.weight * c.weight) / total));
      children.splice(i, 1, ...after.value.children);
    }
    return;
  }
  children.splice(i, 1);
  children[Math.max(0, i - 1)]!.weight += child.weight;
  if (children.length === 1) node.kind = children[0]!.kind;
}

/** As the server puts a pane beside another. */
function put(node: Node, { pane, beside, down, before }: Move): void {
  const leaf = (id: number, weight: number) => Object.assign(half(weight), { kind: { case: "pane" as const, value: id } });
  const { kind } = node;
  if (kind.case === "pane") {
    if (kind.value !== beside) return;
    const children = [leaf(beside, 5000), leaf(pane, 5000)];
    if (before) children.reverse();
    node.kind = { case: "split", value: create(SplitSchema, { down, children }) };
    return;
  }
  if (kind.case !== "split") return;
  const { children } = kind.value;
  const i = children.findIndex((c) => c.kind.case === "pane" && c.kind.value === beside);
  // A split in this direction takes one more.
  if (i >= 0 && kind.value.down === down) {
    const old = children[i]!;
    const given = Math.ceil(old.weight / 2);
    old.weight = Math.max(1, old.weight - given);
    children.splice(before ? i : i + 1, 0, leaf(pane, given));
  } else if (i >= 0) put(children[i]!, { pane, beside, down, before });
  else for (const child of children) put(child, { pane, beside, down, before });
}

/** The tab's tree after the server has done `move`; undefined if it would not. */
export function moved(root: Node, move: Move): Node | undefined {
  const panes = panesOf(root);
  if (move.pane === move.beside || !panes.includes(move.pane) || !panes.includes(move.beside)) return;
  const next = clone(NodeSchema, root);
  take(next, move.pane);
  put(next, move);
  return next;
}

/** What is where, whatever the weights and the splits' numbers. */
function shape(node: Node, name = (pane: number) => pane): string {
  const { kind } = node;
  if (kind.case !== "split") return String(name(kind.case === "pane" ? kind.value : 0));
  return `${kind.value.down ? "d" : "a"}(${kind.value.children.map((c) => shape(c, name)).join(",")})`;
}

const exchange = (a: number, b: number) => (pane: number) => (pane === a ? b : pane === b ? a : pane);

/**
 * The one or two moves that exchange two panes of a tab, which the server has no
 * request for; undefined if no two do.
 */
export function swap(root: Node, a: number, b: number): Move[] | undefined {
  if (a === b) return;
  const wanted = shape(root, exchange(a, b));
  const panes = panesOf(root);
  const moves: Move[] = [];
  for (const pane of [a, b]) {
    for (const other of panes) {
      for (const down of [false, true]) {
        for (const before of [false, true]) if (pane !== other) moves.push({ pane, beside: other, down, before });
      }
    }
  }
  const after = moves.map((move) => moved(root, move)!);
  const one = after.findIndex((tree) => shape(tree) === wanted);
  if (one >= 0) return [moves[one]!];
  for (const [i, tree] of after.entries()) {
    const second = moves.find((move) => shape(moved(tree, move)!) === wanted);
    if (second) return [moves[i]!, second];
  }
}

/**
 * The weights that give the places of `now`, the tree after a swap of `a` and
 * `b`, the sizes they had in `was`.
 */
export function restored(was: Node, now: Node, a: number, b: number): { split: number; weights: number[] }[] {
  if (was.kind.case !== "split" || now.kind.case !== "split") return [];
  const before = was.kind.value.children;
  const { split, children } = now.kind.value;
  if (before.length !== children.length) return [];
  const weights = before.map((child) => child.weight || 1);
  const here = weights.some((weight, i) => weight !== children[i]!.weight) ? [{ split, weights }] : [];
  return [...here, ...children.flatMap((child, i) => restored(before[i]!, child, a, b))];
}

/** The split, its children and the gap that resizing `pane` along `down` moves. */
export interface Border {
  split: number;
  index: number;
  children: Node[];
  /** The part of the tree's area that the split spans along `down`. */
  span: number;
}

/** The nearest split along `down` around `pane`: its gap after the pane, or the one before the last. */
export function border(root: Node, pane: number, down: boolean): Border | undefined {
  let found: Border | undefined;
  let span = 1;
  let node = root;
  while (node.kind.case === "split") {
    const { split, children } = node.kind.value;
    const i = children.findIndex((child) => panesOf(child).includes(pane));
    if (i < 0) return;
    if (node.kind.value.down === down) {
      found = { split, index: Math.min(i, children.length - 2), children, span };
      span *= (children[i]!.weight || 1) / children.reduce((sum, c) => sum + (c.weight || 1), 0);
    }
    node = children[i]!;
  }
  return found;
}

const WHOLE = 10_000;

/**
 * A split's weights with the gap after child `at`, or between the two children
 * `at`, moved by `by` of its span.
 * Neither side goes under `least`, its part of the span, and one that is under it
 * already does not shrink.
 */
export function shifted(weights: readonly number[], at: number | [number, number], by: number, least: [number, number]): number[] {
  const [i, j] = typeof at === "number" ? [at, at + 1] : at;
  const total = weights.reduce((sum, w) => sum + w, 0);
  // As fine as the server takes them.
  const next = weights.map((w) => Math.max(1, Math.round((w * WHOLE) / total)));
  const a = next[i]!;
  const b = next[j]!;
  const low = Math.min(0, Math.round(least[0] * WHOLE) - a);
  const high = Math.max(0, b - Math.round(least[1] * WHOLE));
  const d = Math.max(low, Math.min(high, Math.round(by * WHOLE)));
  next[i] = Math.max(1, a + d);
  next[j] = Math.max(1, b - d);
  return next;
}

/** The pixels a tree needs along `down`, for every pane to have `leaf`. */
export function smallest(node: Node, down: boolean, leaf: { w: number; h: number }): number {
  const { kind } = node;
  if (kind.case !== "split") return down ? leaf.h : leaf.w;
  const { children } = kind.value;
  if (kind.value.down !== down) return Math.max(...children.map((c) => smallest(c, down, leaf)));
  const total = children.reduce((sum, c) => sum + (c.weight || 1), 0);
  return Math.max(...children.map((c) => (smallest(c, down, leaf) * total) / (c.weight || 1)));
}

/**
 * `root`, drawn of the tree `full`, with the weights a split is being given in
 * place of the server's.
 */
export function reweigh(root: Node, full: Node, weights: ReadonlyMap<number, readonly number[]>): Node {
  const { kind } = root;
  if (kind.case !== "split") return root;
  const { split, children } = kind.value;
  const next = weights.get(split);
  const whole = next ? find(full, split) : [];
  const drawn = children.map((child) => {
    const at = whole.findIndex((other) => panesOf(other).includes(panesOf(child)[0]!));
    const inner = reweigh(child, full, weights);
    const weight = at < 0 ? child.weight : next![at]!;
    return inner === child && weight === child.weight ? child : { ...inner, weight };
  });
  if (drawn.every((child, i) => child === children[i])) return root;
  return { ...root, kind: { case: "split", value: { ...kind.value, children: drawn } } };
}
