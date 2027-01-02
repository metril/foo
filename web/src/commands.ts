// Every command of the page: its name, its keys and what it does. Menus,
// tooltips, the key list and the keyboard are all made from this table.
import { type Signal, signal } from "@preact/signals";
import type { Node, Session, Tab } from "./gen/foo_pb.ts";
import { peek, prefs, setPrefs } from "./list.ts";
import { isShell } from "./model/programs.ts";
import { nextNeeding } from "./model/rank.ts";
import { panesOf, sessionView } from "./model/status.ts";
import { beside, border, find, layout, type Move, prune, type Rect, shifted, smallest } from "./model/tree.ts";
import type { CopyMode } from "./term/copy.ts";
import type { Workspace } from "./workspace.ts";

export const PREFIX = "Ctrl+B";
/** How long the page says what went wrong. */
export const SAID_MS = 8_000;
/** The smallest a pane is made by resizing, with the gap around it. */
export const LEAF = { w: 88, h: 56 };

export interface Shortcut {
  /** Pressed after the prefix, and read by `key`, as tmux reads characters. */
  prefix?: boolean;
  key?: string;
  /** Else a chord, read by `code`, which no layout changes. */
  code?: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
  /** Only on a Mac, or only elsewhere. */
  mac?: boolean;
  /** Only when installed: in a tab the browser keeps it for its own window and tabs. */
  app?: boolean;
}

export type Way = "left" | "right" | "up" | "down";
type Resize = `resize${"Left" | "Right" | "Up" | "Down"}${"" | "More"}`;

type TabKey = `tab${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;
type SessionKey = `session${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;

export type CommandId =
  | "newSession" | "endSession" | "renameSession" | "prevSession" | "nextSession" | "lastSession" | "takeOut" | "toList" | "toggleList" | SessionKey
  | "newTab" | "closeTab" | "renameTab" | "nextTab" | "prevTab" | "lastTab" | TabKey
  | "splitRight" | "splitDown" | "closePane" | "zoom" | "movePane" | "toTab" | "toSession" | "swapPrev" | "swapNext"
  | Way | "nextPane" | "lastPane" | Resize | "paste" | "password" | "menu" | "keys" | "undock" | "reopen"
  | "picker" | "pickSession" | "filter" | "activity" | "nextNeeds" | "copyMode" | "copyPage";

export type Group = "Find" | "Sessions" | "Tabs" | "Panes" | "Move" | "Resize" | "Copy mode" | "Other";

export interface Command {
  id: CommandId;
  label: string;
  group: Group;
  keys: Shortcut[];
  /** `pane`: the one a header or menu is about; else the focused one. */
  enabled(pane?: number): boolean;
  run(pane?: number): void;
}

/** Where the Move mode has put its pane; nothing is sent until it is kept. */
export interface Moving {
  pane: number;
  session: number;
  tab: number;
  /** The tab's tree when the mode began, and as it is drawn. */
  base: Node;
  tree: Node;
  moves: Move[];
}

export type Over = { pane: number; edge: Way } | { session: number };
/** A pane dragged by its header and what it is over, or a row of the list and where it would land. */
export interface Drag {
  pane?: number;
  over?: Over;
  line?: { key: string; after: boolean };
}
/** `list`: in its row of the list. `back`: the keyboard came from there. */
export type Renaming = ({ session: number } | { tab: number }) & { list?: boolean; back?: boolean };

/** Where the keyboard was: an element, and of a row of the list its key, as the row may be drawn anew. */
export interface Where {
  element: HTMLElement | null;
  row?: string;
}

/** What the page shows for its commands. */
export interface Ui {
  /** The prefix waits for its key. */
  prefix: Signal<boolean>;
  moving: Signal<Moving | undefined>;
  drag: Signal<Drag | undefined>;
  /** A gap being dragged: what puts it back. */
  resizing: Signal<(() => void) | undefined>;
  menu: Signal<{ pane: number; x: number; y: number } | undefined>;
  dialog: Signal<
    | { kind: "keys" }
    | { kind: "picker"; sessions: boolean }
    | { kind: "end"; session: number; name: string; several: boolean; why: string }
    | undefined
  >;
  /** The list's filter, and what had the keyboard before it. */
  filter: Signal<{ query: string; from: Where } | undefined>;
  /** Activity is open: what had the keyboard before it. */
  activity: Signal<{ from: Where } | undefined>;
  renaming: Signal<Renaming | undefined>;
  /** Said in a pane's header. */
  said: Signal<{ pane: number; text: string } | undefined>;
  /** What each pane's card can be asked for. */
  panes: Map<number, { password(): void; send(bytes: Uint8Array): void; paste(text: string): void; copy(): CopyMode | undefined }>;
}

const state = (): Ui => ({
  prefix: signal(false),
  moving: signal(),
  drag: signal(),
  resizing: signal(),
  menu: signal(),
  dialog: signal(),
  filter: signal(),
  activity: signal(),
  renaming: signal(),
  said: signal(),
  panes: new Map(),
});

export let ui = state();
export let mac = false;
let workspace: Workspace;

/** For the page there is; `isMac` chooses the keys. */
export function bind(to: Workspace, isMac = /Mac|iP(hone|ad)/.test(navigator.platform)): Ui {
  if (to !== workspace) ui = state();
  workspace = to;
  mac = isMac;
  return ui;
}

/** Says it in the pane's header, for a while. */
export function say(pane: number, text: string, ms = SAID_MS): void {
  const { said } = ui;
  const now = { pane, text };
  said.value = now;
  setTimeout(() => said.peek() === now && (said.value = undefined), ms);
}

// What commands are about.

const focused = (pane?: number) => pane ?? workspace.arrangement.focused.value;
const online = () => workspace.online.value;
const layouts = () => online() && workspace.model.layouts.value;
const known = (pane: number) => workspace.model.panes.value.has(pane);
/** One that is there and not in another window. */
const visible = (pane: number) => known(pane) && workspace.shows(pane);

/** Where a pane is, with its tab's tree. */
export function where(pane: number): { session: Session; tab: Tab; root: Node; panes: number[] } | undefined {
  for (const session of workspace.model.sessions.value) {
    for (const tab of session.tabs) {
      const root = panesOf(tab.root).includes(pane) ? prune(tab.root!, known) : undefined;
      if (root && known(pane)) return { session, tab, root, panes: panesOf(root) };
    }
  }
}
/** As `where`, with only what this page draws of the tab. */
function here(pane?: number): ReturnType<typeof where> {
  const id = focused(pane);
  const at = where(id);
  const root = at && prune(at.tab.root!, visible);
  return at && root && visible(id) ? { ...at, root, panes: panesOf(root) } : undefined;
}
const current = () => {
  const entry = workspace.arrangement.current();
  return entry && workspace.model.sessions.value.find((s) => s.session === entry.session);
};
const show = (tab: Tab | undefined) => tab && workspace.arrangement.show({ session: current()!.session, tab: tab.tab });
const round = <T>(list: readonly T[], at: number) => list[(at + list.length) % list.length];

/** The shown tabs' panes, unzoomed, in one area: two sessions have half each. */
function onScreen(): Map<number, Rect> {
  const shown = workspace.arrangement.shown.value;
  const rects = new Map<number, Rect>();
  shown.forEach((entry, i) => {
    const tab = workspace.model.sessions.value.find((s) => s.session === entry.session)?.tabs.find((t) => t.tab === entry.tab);
    const root = tab && prune(tab.root!, visible);
    if (root) for (const [pane, r] of layout(root).panes) rects.set(pane, { ...r, x: (i + r.x) / shown.length, w: r.w / shown.length });
  });
  return rects;
}

/** Ends every pane of a session, asking first if the host says that would stop something. */
export function endSession(id: number): void {
  const info = (pane: number) => workspace.model.panes.peek().get(pane);
  const ask = (busy: readonly number[]) => {
    const session = workspace.model.sessions.peek().find((s) => s.session === id);
    if (!session) return;
    const name = sessionView(session, info, (pane) => workspace.seen.at(pane), "", focused())?.name ?? "";
    const several = session.tabs.flatMap((tab) => panesOf(tab.root)).length > 1;
    // A shell in front is busy for what stands behind it, which has no name here.
    const programs = busy.map((pane) => info(pane)?.status?.program ?? "").filter((program) => program && !isShell(program));
    const why = programs.length ? `Still running: ${[...new Set(programs)].join(", ")}.` : busy.length ? "Something in it is still running or paused." : "";
    ui.dialog.value = { kind: "end", session: id, name, several, why };
  };
  // Below version 3 nothing says, so it always asks.
  if (!workspace.model.layouts.peek()) return ask([]);
  void workspace.end(id, false).then((busy) => busy.length && ask(busy));
}

const toFocused = () => workspace.arrangement.focus(workspace.arrangement.focused.peek());

/** Back to `to` as a dialog closes; if it is gone, to the focused pane. */
export function giveBack(to: HTMLElement | null | undefined): void {
  to?.focus();
  if (to && to !== document.body && document.activeElement === to) return;
  peek.value = false;
  toFocused();
}

const whereNow = (): Where => {
  const element = document.activeElement as HTMLElement | null;
  return { element, row: element?.closest<HTMLElement>(".sidebar [data-key]")?.dataset.key };
};

/** Back to where it was, once what took the keyboard is gone from the page. */
function returnTo({ element, row }: Where): void {
  queueMicrotask(() => {
    const to = row ? document.querySelector<HTMLElement>(`.sidebar [data-key="${row}"]`) : element;
    // A hidden list that was shown goes: Firefox and WebKit say nothing of the
    // keyboard leaving by the removal of what had it.
    if (!to?.closest(".sidebar")) peek.value = false;
    giveBack(to);
  });
}

/** `back`: the keyboard, if it is in the filter or on a row, returns to where it was. */
export function closeFilter(back: boolean): void {
  const open = ui.filter.peek();
  if (!open) return;
  const had = !!document.activeElement?.closest(".sidebar");
  ui.filter.value = undefined;
  if (back && had) returnTo(open.from);
}

export function closeActivity(back: boolean): void {
  const open = ui.activity.peek();
  if (!open) return;
  // Its eye holds the keyboard for one on a side with nothing in it.
  const had = !!document.activeElement?.closest(".activity, .sidebar [data-eye]");
  ui.activity.value = undefined;
  if (back && had) returnTo(open.from);
}

const onSide = () => prefs.peek().side === "left" || prefs.peek().side === "right";

function openFilter(): void {
  // Activity's own, on a bar.
  if (ui.activity.peek() && !onSide()) return void document.querySelector<HTMLElement>(".activity input")?.focus();
  const from = whereNow();
  closeActivity(false);
  if (prefs.peek().hidden) peek.value = true;
  if (ui.filter.peek()) document.querySelector<HTMLElement>(".filter input")?.focus();
  else ui.filter.value = { query: "", from };
}

function toggleActivity(): void {
  if (ui.activity.peek()) return closeActivity(true);
  const from = whereNow();
  closeFilter(false);
  // On a side it is shown where the list is.
  if (onSide() && prefs.peek().hidden) peek.value = true;
  ui.activity.value = { from };
}

const needy = () => nextNeeding(workspace.model, (pane) => workspace.seen.at(pane), focused());

/**
 * One of the prefix's keys while `row` of the list has the keyboard: a session,
 * a tab or a pane row is what its command is about, and `x` and `&` close
 * nothing but the row. False if the command is as anywhere.
 */
export function atRow(id: CommandId, row: string): boolean {
  const kind = row[0];
  const of = Number(row.slice(1));
  if (id === "closePane") {
    if (kind === "p" && commands.closePane.enabled(of)) commands.closePane.run(of);
  } else if (id === "closeTab") {
    const tab = workspace.model.sessions.value.flatMap((s) => s.tabs).find((t) => t.tab === of);
    if (kind === "t" && layouts()) void workspace.close(...panesOf(tab?.root));
  } else if ((id === "renameSession" && kind === "s") || (id === "renameTab" && kind === "t")) {
    if (layouts()) ui.renaming.value = { ...(kind === "s" ? { session: of } : { tab: of }), list: true, back: true };
  } else return false;
  return true;
}

// The table.

type Def = Omit<Command, "id">;

const after = (key: string, more: Shortcut = {}): Shortcut => ({ prefix: true, key, ...more });
/** A ⌘ chord of the designs: Ctrl+Shift off a Mac. */
const chord = (code: string, pc = code, shift = false): Shortcut[] => [
  { code, meta: true, shift, mac: true },
  { code: pc, ctrl: true, shift: true, mac: false },
];
const installed = (keys: Shortcut[]) => keys.map((k) => ({ ...k, app: true }));
const everywhere = (code: string): Shortcut => ({ code, shift: true, alt: true });

function pane(label: string, group: Group, keys: Shortcut[], enabled: (id: number) => unknown, run: (id: number) => void): Def {
  return { label, group, keys, enabled: (p) => !!enabled(focused(p)), run: (p) => run(focused(p)) };
}

const ARROWS: Record<Way, string> = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
const WAYS = Object.keys(ARROWS) as Way[];
const title = (way: Way) => (way[0]!.toUpperCase() + way.slice(1)) as "Left" | "Right" | "Up" | "Down";

function move(way: Way): Def {
  const to = (id: number) => beside(onScreen(), id, way, workspace.arrangement.recentPanes());
  const keys = [after(ARROWS[way]), { code: ARROWS[way], meta: true, alt: true, mac: true }];
  return pane(`Pane ${way === "up" ? "above" : way === "down" ? "below" : `to the ${way}`}`, "Move", keys, to, (id) => {
    const other = to(id);
    if (other !== undefined) workspace.arrangement.focus(other);
  });
}

function resize(way: Way, cells: number): Def {
  const down = way === "up" || way === "down";
  const found = (id: number) => {
    const at = here(id);
    return at && layouts() ? border(at.root, id, down) : undefined;
  };
  const run = (id: number) => {
    const { arrangement, streams } = workspace;
    arrangement.focus(id);
    if (arrangement.zoomed.peek()) arrangement.zoom();
    const at = found(id);
    const size = streams.of(id)?.size();
    const area = document.querySelector(".panes")?.getBoundingClientRect();
    if (!at || !size || !area) return;
    const cell = down ? size.heightPx / size.rows : size.widthPx / size.cols;
    const span = at.span * (down ? area.height : area.width / arrangement.shown.peek().length);
    if (!span) return;
    // A weight for every child the host has, of which some may be in other windows.
    const all = find(where(id)!.tab.root!, at.split);
    const places = at.children.map((child) => all.findIndex((other) => panesOf(other).includes(panesOf(child)[0]!)));
    const weights = workspace.weightsOf(at.split) ?? all.map((c) => c.weight || 1);
    const sum = weights.reduce((a, b) => a + b, 0);
    const total = places.reduce((a, place) => a + weights[place]!, 0) / sum;
    const least = (i: number) => (smallest(at.children[i]!, down, LEAF) / span) * total;
    const sign = way === "left" || way === "up" ? -1 : 1;
    const sides: [number, number] = [places[at.index]!, places[at.index + 1]!];
    workspace.resize(at.split, shifted(weights, sides, ((sign * cells * cell) / span) * total, [least(at.index), least(at.index + 1)]));
  };
  const more = cells > 1;
  const keys = [after(ARROWS[way], more ? { alt: true } : { ctrl: true })];
  return pane(`Resize ${way}${more ? ` by ${cells}` : ""}`, "Resize", keys, found, run);
}

function swapped(label: string, key: string, by: number): Def {
  const other = (id: number) => {
    const at = layouts() ? here(id) : undefined;
    return at && at.panes.length > 1 ? round(at.panes, at.panes.indexOf(id) + by) : undefined;
  };
  return pane(label, "Panes", [after(key)], other, (id) => {
    const found = other(id);
    if (found !== undefined) void workspace.swap(id, found);
  });
}

function otherSession(label: string, key: string, by: number): Def {
  const next = () => {
    // Those wholly in other windows are passed over: stepping is not choosing.
    const all = workspace.model.sessions.value.filter((s) => s.session === current()?.session || workspace.here(s.session));
    const at = all.findIndex((s) => s.session === current()?.session);
    return all.length > 1 ? round(all, at + by) : undefined;
  };
  return { label, group: "Sessions", keys: [after(key)], enabled: () => !!next(), run: () => void workspace.arrangement.show({ session: next()!.session }) };
}

/** ⌘1 to ⌘9: in the list's order. A Mac's browser keeps those in a tab. */
function numbered(n: number): Def {
  const at = () => workspace.model.sessions.value[n - 1];
  const [apple, other] = chord(`Digit${n}`);
  return {
    label: `Session ${n}`, group: "Sessions", keys: [...installed([apple!]), other!],
    enabled: () => !!at(), run: () => workspace.arrangement.show({ session: at()!.session }),
  };
}

function otherTab(label: string, key: string, tab: () => Tab | undefined): Def {
  return { label, group: "Tabs", keys: [after(key)], enabled: () => !!tab(), run: () => void show(tab()) };
}
const nextTab = (by: number) => () => {
  const chosen = workspace.arrangement.current()?.tab;
  const tabs = current()?.tabs.filter((t) => t.tab === chosen || !workspace.away({ tab: t.tab }));
  return tabs && tabs.length > 1 ? round(tabs, tabs.findIndex((t) => t.tab === chosen) + by) : undefined;
};

const lastSession = () => workspace.arrangement.order.value.find((id) => id !== current()?.session && workspace.here(id));

/** Not while a password is asked for, which is not to be read past. */
const readable = (id: number) => !workspace.model.panes.value.get(id)?.asksSecret && ui.panes.get(id)?.copy();
const reading = (label: string, key: string, page: boolean) =>
  pane(label, "Copy mode", [after(key)], readable, (id) => {
    workspace.arrangement.focus(id);
    const copy = ui.panes.get(id)?.copy();
    copy?.enter();
    if (page) copy?.page(-1);
  });

const split = (label: string, down: boolean, keys: Shortcut[]) =>
  pane(label, "Panes", keys, (id) => layouts() && here(id), (id) => void workspace.split(id, down));

const pick = (label: string, sessions: boolean, keys: Shortcut[]): Def => ({
  label, group: "Find", keys, enabled: () => true, run: () => void (ui.dialog.value = { kind: "picker", sessions }),
});

const DEFS: Record<CommandId, Def> = {
  picker: pick("Go to a session or pane", false, [after("w"), everywhere("KeyK"), { code: "KeyK", meta: true, mac: true }]),
  pickSession: pick("Go to a session", true, [after("s")]),
  activity: {
    label: "Activity", group: "Find", keys: [everywhere("KeyA"), { code: "Period", meta: true, mac: true }],
    enabled: () => true, run: toggleActivity,
  },
  nextNeeds: {
    label: "Next pane that needs you", group: "Find",
    keys: [after("n", { alt: true }), everywhere("KeyU"), { code: "KeyN", meta: true, alt: true, mac: true }],
    enabled: () => !!needy(),
    run: () => workspace.arrangement.show(needy()!),
  },
  filter: {
    label: "Filter the list", group: "Find", keys: [everywhere("KeyF"), { code: "KeyF", meta: true, alt: true, mac: true }],
    enabled: () => onSide() || !!ui.activity.peek(), run: openFilter,
  },
  newSession: {
    label: "New session", group: "Sessions", keys: [everywhere("KeyN"), ...installed(chord("KeyN"))],
    enabled: () => true, run: () => void workspace.create(),
  },
  endSession: {
    label: "End session", group: "Sessions", keys: [],
    enabled: () => online() && !!current(), run: () => endSession(current()!.session),
  },
  renameSession: {
    label: "Rename session", group: "Sessions", keys: [after("$")],
    enabled: () => layouts() && !!current(), run: () => void (ui.renaming.value = { session: current()!.session }),
  },
  prevSession: otherSession("Previous session", "(", -1),
  nextSession: otherSession("Next session", ")", 1),
  lastSession: {
    label: "Last session", group: "Sessions", keys: [after("L")],
    enabled: () => lastSession() !== undefined, run: () => workspace.arrangement.show({ session: lastSession()! }),
  },
  takeOut: {
    label: "Take the session out of the window", group: "Sessions", keys: [after("d")],
    enabled: () => !!current(), run: () => workspace.takeOut(current()!.session),
  },
  toList: {
    label: "To the session list, and back", group: "Sessions", keys: [everywhere("KeyS")],
    enabled: () => true,
    run: () => {
      if (document.activeElement?.closest(".sidebar")) return toFocused();
      const stop =
        document.querySelector<HTMLElement>('.sidebar [role="treeitem"][tabindex="0"], .sidebar .act[tabindex="0"]') ??
        document.querySelector<HTMLElement>(".sidebar .activity");
      // Hidden, it is shown for as long as the keyboard is in it.
      if (stop) stop.focus();
      else peek.value = true;
    },
  },
  toggleList: {
    label: "Hide or show sessions", group: "Sessions", keys: chord("Slash"),
    enabled: () => true,
    run: () => {
      const hidden = !prefs.peek().hidden;
      // The keyboard does not go with the list.
      if (hidden && document.activeElement?.closest(".sidebar")) toFocused();
      peek.value = false;
      setPrefs({ hidden });
    },
  },
  ...(Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [`session${i + 1}`, numbered(i + 1)]),
  ) as Record<SessionKey, Def>),

  newTab: {
    label: "New tab", group: "Tabs", keys: [after("c"), everywhere("KeyT"), ...installed(chord("KeyT"))],
    // With no session in the window, it makes one.
    enabled: () => (current() ? layouts() : online()),
    run: () => void (current() ? workspace.newTab(current()!.session, focused()) : workspace.create()),
  },
  closeTab: {
    label: "Close tab", group: "Tabs", keys: [after("&")],
    enabled: () => layouts() && !!current(),
    run: () => void workspace.close(...(here()?.panes ?? [])),
  },
  renameTab: {
    label: "Rename tab", group: "Tabs", keys: [after(",")],
    enabled: () => layouts() && !!current(), run: () => void (ui.renaming.value = { tab: workspace.arrangement.current()!.tab }),
  },
  nextTab: otherTab("Next tab", "n", nextTab(1)),
  prevTab: otherTab("Previous tab", "p", nextTab(-1)),
  lastTab: otherTab("Last tab", "l", () => current()?.tabs.find((t) => t.tab === workspace.arrangement.lastTab())),
  ...(Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [`tab${i}`, otherTab(`Tab ${i}`, String(i), () => current()?.tabs[i])]),
  ) as Record<TabKey, Def>),

  splitRight: split("Split right", false, [after("%"), ...chord("KeyD")]),
  splitDown: split("Split down", true, [after('"'), ...chord("KeyD", "KeyE", true)]),
  zoom: pane("Zoom", "Panes", [after("z")], (id) => workspace.arrangement.zoomed.value || (here(id)?.panes.length ?? 0) > 1, (id) => {
    workspace.arrangement.focus(id);
    workspace.arrangement.zoom();
  }),
  closePane: pane("Close pane", "Panes", [after("x"), everywhere("KeyW"), ...installed(chord("KeyW"))], (id) => layouts() && here(id), (id) => void workspace.close(id)),
  movePane: pane("Move pane…", "Panes", [], (id) => layouts() && (here(id)?.panes.length ?? 0) > 1, (id) => {
    const { arrangement } = workspace;
    arrangement.focus(id);
    if (arrangement.zoomed.peek()) arrangement.zoom();
    const { session, tab } = here(id)!;
    const base = prune(tab.root!, visible)!;
    ui.moving.value = { pane: id, session: session.session, tab: tab.tab, base, tree: base, moves: [] };
  }),
  toTab: pane("Move to a new tab", "Panes", [after("!")], (id) => layouts() && (here(id)?.panes.length ?? 0) > 1, (id) => {
    void workspace.place(id, { case: "session", value: here(id)!.session.session });
  }),
  toSession: pane(
    "Move to a new session", "Panes", [],
    (id) => layouts() && (here(id)?.session.tabs.flatMap((t) => panesOf(t.root)).length ?? 0) > 1,
    (id) => void workspace.place(id, { case: "newSession", value: true }),
  ),
  swapPrev: swapped("Swap with the pane before", "{", -1),
  swapNext: swapped("Swap with the pane after", "}", 1),

  left: move("left"),
  right: move("right"),
  up: move("up"),
  down: move("down"),
  nextPane: {
    label: "Next pane", group: "Move", keys: [after("o")],
    enabled: () => onScreen().size > 1,
    run: () => {
      const panes = [...onScreen().keys()];
      workspace.arrangement.focus(round(panes, panes.indexOf(focused()) + 1)!);
    },
  },
  lastPane: {
    label: "Last pane", group: "Move", keys: [after(";")],
    enabled: () => workspace.arrangement.focused.value > 0 && workspace.arrangement.lastPane() !== undefined,
    run: () => workspace.arrangement.focus(workspace.arrangement.lastPane()!),
  },

  ...(Object.fromEntries(
    WAYS.flatMap((way) => [
      [`resize${title(way)}`, resize(way, 1)],
      [`resize${title(way)}More`, resize(way, 5)],
    ]),
  ) as Record<Resize, Def>),

  copyMode: reading("Scroll back and copy", "[", false),
  copyPage: reading("Scroll back a page", "PageUp", true),
  paste: pane("Paste", "Other", [after("]")], (id) => ui.panes.has(id), (id) => void paste(id)),
  password: pane("Password field", "Other", [everywhere("KeyP")], (id) => ui.panes.has(id), (id) => ui.panes.get(id)?.password()),
  menu: pane("Pane menu", "Other", [after(">")], (id) => here(id), (id) => {
    const box = document.querySelector(`.pane[data-pane="${id}"] header`)?.getBoundingClientRect();
    ui.menu.value = { pane: id, x: (box?.left ?? 0) + 8, y: box?.bottom ?? 0 };
  }),
  undock: {
    // The same button and key both ways.
    get label() {
      return workspace?.own ? "Dock back" : "Open in its own window";
    },
    group: "Panes", keys: [everywhere("KeyO"), { code: "KeyU", meta: true, alt: true, mac: true }],
    enabled: (p) => !!workspace.own || (online() && known(focused(p))),
    run: (p) => void (workspace.own ? workspace.own.dock(focused(p)) : workspace.undock({ pane: focused(p) })),
  },
  reopen: {
    label: "Reopen windows", group: "Other", keys: [],
    enabled: () => !!workspace.windows?.closed.value.length, run: () => workspace.reopen(),
  },
  keys: { label: "Keyboard shortcuts", group: "Other", keys: [after("?")], enabled: () => true, run: () => void (ui.dialog.value = { kind: "keys" }) },
};

export const commands = Object.fromEntries(
  Object.entries(DEFS).map(([id, def]) => [id, Object.assign(def, { id: id as CommandId })]),
) as Record<CommandId, Command>;

/** What makes sense for one tab with no list: all a window of its own offers. */
const ALONE = /^(split|resize|swap|closePane|zoom|movePane|left|right|up|down|nextPane|lastPane|paste|password|menu|keys|undock|copy)/;
export const offered = (id: CommandId) => !workspace?.own || ALONE.test(id);

/**
 * The clipboard's text goes to the pane, if the browser gives it. With the
 * keyboard in a password field it goes there, or nowhere: never to the program.
 */
async function paste(pane: number): Promise<void> {
  const at = document.activeElement;
  const field = at instanceof HTMLInputElement && at.type === "password" ? at : undefined;
  try {
    const text = await navigator.clipboard.readText();
    if (!field) ui.panes.get(pane)?.paste(text);
    else if (document.activeElement === field && field.closest(`[data-pane="${pane}"]`)) {
      // As a paste into a one-line field: without its line breaks.
      field.setRangeText(text.replace(/[\r\n]/g, ""), field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
    }
  } catch {
    // Refused, or not there without https.
    say(pane, "The browser refused to paste.");
  }
}

// The keys.

const all = Object.values(commands);
/** A window of its own, with none of the browser's tabs around it. */
const OWN_WINDOW = ["standalone", "minimal-ui", "window-controls-overlay"].map((mode) => `(display-mode: ${mode})`).join(", ");
export const inOwnWindow = () => !!globalThis.matchMedia?.(OWN_WINDOW).matches;
const ours = (key: Shortcut, isMac: boolean) => (key.mac === undefined || key.mac === isMac) && (!key.app || inOwnWindow());

/** The command of a chord. */
export function shortcut(event: KeyboardEvent, isMac: boolean): CommandId | undefined {
  return all.find((command) => offered(command.id) &&
    command.keys.some(
      (k) =>
        !k.prefix && ours(k, isMac) && k.code === event.code && !!k.ctrl === event.ctrlKey && !!k.alt === event.altKey &&
        !!k.shift === event.shiftKey && !!k.meta === event.metaKey,
    ),
  )?.id;
}

/** The command of the key after the prefix. */
export function afterPrefix(
  { key, code, ctrlKey, altKey, shiftKey, metaKey }: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> & { code?: string },
  isMac: boolean,
): CommandId | undefined {
  if (metaKey) return;
  const arrow = key.startsWith("Arrow");
  if (arrow && shiftKey) return;
  if (!arrow && altKey && !ctrlKey) {
    // A Mac's Option makes another character of the letter, so its key says which.
    const letter = /^Key([A-Z])$/.exec(code ?? "")?.[1]?.toLowerCase();
    const held = all.find((command) => offered(command.id) && command.keys.some((k) => k.prefix && k.alt && (k.key === key || k.key === letter)));
    if (held) return held.id;
  }
  // AltGr is Ctrl and Alt on some systems, and a Mac's Option is Alt.
  if (!arrow && ((ctrlKey && !altKey) || (!isMac && altKey && !ctrlKey))) return;
  return all.find((command) => offered(command.id) &&
    command.keys.some((k) => k.prefix && k.key === key && (arrow ? !!k.ctrl === ctrlKey && !!k.alt === altKey : !k.alt)),
  )?.id;
}

const NAMES: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Slash: "/", Period: ".", PageUp: "Page Up" };

function written(k: Shortcut, isMac: boolean): string {
  const name = k.prefix ? (NAMES[k.key!] ?? k.key!) : (NAMES[k.code!] ?? k.code!.replace(/^(Key|Digit)/, ""));
  const held = isMac
    ? `${k.ctrl ? "⌃" : ""}${k.alt ? "⌥" : ""}${k.shift ? "⇧" : ""}${k.meta ? "⌘" : ""}`
    : `${k.ctrl ? "Ctrl+" : ""}${k.shift ? "Shift+" : ""}${k.alt ? "Alt+" : ""}`;
  return k.prefix ? `${isMac ? "⌃B" : PREFIX} ${held}${name}` : held + name;
}

/** Every way to press a command on this platform. */
export function keysOf(id: CommandId, isMac = mac): string[] {
  return commands[id].keys.filter((k) => ours(k, isMac)).map((k) => written(k, isMac));
}

/** The one shortcut that stands for a command: a chord before the prefix. */
export function shown(id: CommandId, isMac = mac): string {
  const keys = commands[id].keys.filter((k) => ours(k, isMac));
  // ⇧⌥ before the ⌘ form of the same command, which browsers may keep.
  const best = keys.find((k) => !k.prefix && k.mac === undefined) ?? keys.find((k) => !k.prefix) ?? keys[0];
  return best ? written(best, isMac) : "";
}
