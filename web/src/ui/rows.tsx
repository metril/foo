// What the list on a side and the bar share: a row, each row's view, the keys,
// the menu and dragging. Events are heard once, on the list, and a row is told
// all it shows but its view, so that one event draws one row.
import { computed, type ReadonlySignal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { closeActivity, closeFilter, commands, type CommandId, endSession, shown, ui } from "../commands.ts";
import type { Session, Tab } from "../gen/foo_pb.ts";
import type { Link } from "../link/link.ts";
import { peek, prefs, setPrefs, SIDES } from "../list.ts";
import { Ages, paneView, panesOf, sessionView, type State, steady, tabView } from "../model/status.ts";
import type { Out } from "../windows.ts";
import type { Workspace } from "../workspace.ts";
import { Icon, type IconName } from "./icons.tsx";
import { useLeave } from "./leave.ts";
import { type MenuItem, useMenu } from "./Menu.tsx";
import { Rename } from "./Rename.tsx";

/** Moved less than this, it was a click. */
const SLACK = 5;
/** Within this a second press is taken for a double-click. */
const DOUBLE_MS = 500;
/** A click follows its release well within this. */
const CLICK_MS = 50;
/** This near the list's top or bottom, a drag scrolls it, this far a frame. */
const EDGE = 24;
const STEP = 8;

export interface View {
  state: State;
  words: string;
  since?: number;
  icon: IconName;
  name: string;
  folder: string;
  text?: string;
  /** Of a session or a tab, the pane that the view is of. */
  pane?: number;
}

export type Kind = "session" | "tab" | "pane";

const ages = new WeakMap<Workspace, Ages>();
const agesOf = (workspace: Workspace) => {
  let held = ages.get(workspace);
  if (!held) ages.set(workspace, (held = new Ages(() => workspace.model.clock())));
  return held;
};

/** To a window of its own, or back from it. */
export function windowItem(workspace: Workspace, what: Out): MenuItem {
  return workspace.away(what)
    ? { label: "Dock back", run: () => workspace.dockBack(what) }
    : { label: "Open in its own window", run: () => void workspace.undock(what) };
}

/** One signal for each row, made anew when what it was made with changes. */
export function useViews(workspace: Workspace) {
  type Held = { made: readonly unknown[]; view: ReadonlySignal<View | undefined> };
  const held = useRef(new Map<string, Held>());
  const now = new Map<string, Held>();
  const { model, seen } = workspace;
  const home = model.home.value;
  const pane = (id: number) => model.pane(id).value;
  const at = (id: number) => seen.at(id);
  const view = (key: string, made: readonly unknown[], compute: () => View | undefined) => {
    let entry = now.get(key) ?? held.current.get(key);
    if (!entry || made.some((item, i) => item !== entry!.made[i])) entry = { made, view: steady(compute) };
    now.set(key, entry);
    return entry.view;
  };
  // What this render does not ask for is let go.
  useLayoutEffect(() => void (held.current = now));
  return {
    session: (session: Session, focused?: number) =>
      view(`s${session.session}`, [session, home, focused], () => sessionView(session, pane, at, home, focused)),
    tab: (tab: Tab) => view(`t${tab.tab}`, [tab, home], () => tabView(tab, pane, at, home)),
    pane: (id: number) =>
      view(`p${id}`, [home], () => {
        const info = pane(id);
        return info && paneView(info, at(id), home);
      }),
  };
}

export interface RowProps {
  workspace: Workspace;
  of: string;
  kind: Kind;
  id: number;
  view: ReadonlySignal<View | undefined>;
  level: number;
  /** Takes the Tab key. */
  stop: boolean;
  bar?: boolean;
  current?: boolean;
  expanded?: boolean;
  /** A dragged row would land before or after this one. */
  line?: "before" | "after";
  /** A dragged pane would land in this session. */
  drop?: boolean;
  renaming?: boolean;
  /** Another row would read the same: its folder tells them apart. */
  same?: boolean;
  /** The keyboard goes back to the row when the name is done. */
  back?(key: string): void;
}

const indent = (level: number) => ({ paddingLeft: `${12 + 18 * (level - 2)}px` });

export function Row({ workspace, of, kind, id, view, level, stop, bar, current, expanded, line, drop, renaming, same, back }: RowProps) {
  const now = view.value;
  /** How wide a bar's entry was as a row, which its name field is then too, at least. */
  const wide = useRef<number>(undefined);
  if (!renaming) wide.current = undefined;
  else if (bar) wide.current ??= document.querySelector(`.bar [data-key="${of}"]`)?.getBoundingClientRect().width;
  if (!now) return null;
  const { arrangement } = workspace;
  if (renaming) {
    const origin = ui.renaming.peek();
    return (
      <div class={`row naming ${now.state}`} data-key={of} data-level={level} role="none" style={bar ? { minWidth: `${wide.current}px` } : indent(level)}>
        <Icon name={now.icon} />
        <Rename
          label={kind === "tab" ? "Tab name" : "Session name"}
          value={now.name}
          done={(name, byKey) => {
            ui.renaming.value = undefined;
            if (name !== undefined) void workspace.rename({ case: kind === "tab" ? "tab" : "session", value: id }, name);
            if (!byKey) return;
            if (origin?.back && !peek.peek() && !prefs.peek().hidden) back?.(of);
            else arrangement.focus(arrangement.focused.peek());
          }}
        />
      </div>
    );
  }
  // A pane asks since a time, which says how long it has waited.
  const words = kind === "pane" && now.state === "needs" && now.since ? `${now.words} ${agesOf(workspace).of(now.since)}` : now.words;
  const away = workspace.away(kind === "session" ? { session: id } : kind === "tab" ? { tab: id } : { pane: id });
  const said = away ? [words, "own window"].filter(Boolean).join(" · ") : words;
  const dir = same ? (now.folder.split("/").filter(Boolean).at(-1) ?? now.folder) : "";
  const tip = [now.name, now.folder, bar ? said : ""].filter(Boolean).join("\n");
  return (
    <button
      class={`row ${now.state}${drop ? " drop" : ""}${line ? ` line-${line}` : ""}`}
      role="treeitem"
      data-key={of}
      data-session={kind === "session" ? id : undefined}
      aria-level={level}
      aria-current={current ? "true" : undefined}
      aria-selected={current ? "true" : undefined}
      aria-expanded={expanded}
      aria-label={dir || (bar && said) ? [now.name, dir, said].filter(Boolean).join(", ") : undefined}
      tabIndex={stop ? 0 : -1}
      title={tip}
      style={bar ? undefined : indent(level)}
    >
      <Icon name={now.icon} />
      {/* A bar has no room for words. */}
      {bar && away && <span class="away"><Icon name="undock" /></span>}
      <span class="name" dir="auto">{now.name}</span>
      {dir && <span class="folder" dir="auto">{dir}</span>}
      {!bar && said && <span class="state">{said}</span>}
    </button>
  );
}

const itemOf = (target: EventTarget | null) => (target as Element | null)?.closest?.<HTMLElement>("[data-key]") ?? undefined;
const idOf = (key: string) => Number(key.slice(1));

/** The row that had the keyboard in a list as it gave way to the other kind. */
let carried: string | undefined;

/** The keys, the mouse and the menu of the list `nav`, and who has its keyboard. */
export function useTree(workspace: Workspace, link: Link, { bar, over }: { bar: boolean; over: boolean }) {
  const { arrangement, model } = workspace;
  const nav = useRef<HTMLElement>(null);
  const { opener, menu } = useMenu();
  /** The row with the keyboard; it is never folded away. */
  const [at, setAt] = useState<string>();
  /** The sessions whose panes are folded away, by this page. */
  const [shut, setShut] = useState<ReadonlySet<number>>(new Set());
  /** To be given the keyboard once drawn. */
  const wanted = useRef<string | undefined>(undefined);
  /** What a click left, which stays as it was while it may be a double-click. */
  const [hold, setHold] = useState<{ current?: number; rows: (string | undefined)[] }>();
  const before = useRef<{ current?: number; at?: string }>(undefined);
  /** The row of the click, which a double-click is about. */
  const first = useRef<string | undefined>(undefined);
  /** A button is down on the list. */
  const pointing = useRef(false);
  /**
   * The press that is not yet done with: down until its click, which comes a
   * moment after the release, and for some presses not at all.
   */
  const pressed = useRef<object>(undefined);
  /** What is to follow a press that outlasted that time. */
  const overdue = useRef<() => void>(undefined);
  useEffect(() => {
    if (!hold) return;
    // Only this one: a click since then has its own.
    const end = () => setHold((now) => (now === hold ? undefined : now));
    // Nothing moves under a press: only once it is done with.
    const timer = setTimeout(() => (pressed.current ? (overdue.current = end) : end()), DOUBLE_MS);
    return () => clearTimeout(timer);
  }, [hold]);
  const shift = useRef(false);
  /** Until the click of a drag's release, which is not one. */
  const dragged = useRef(false);

  /**
   * The row with the keyboard, and its place: a row that a new order moves, or
   * that ends, loses it by that. Kept as it is given, since a row can be gone
   * before the list is next drawn.
   */
  const had = useRef<{ key: string; place: number }>(undefined);
  const note = () => {
    const now = document.activeElement;
    if (!nav.current?.contains(now)) return;
    const row = itemOf(now);
    had.current = row && { key: row.dataset.key!, place: [...nav.current.querySelectorAll("[data-key]")].indexOf(row) };
  };
  const find = (key: string) => {
    const row = nav.current?.querySelector<HTMLElement>(`[data-key="${key}"]`);
    return row?.classList.contains("naming") ? row.querySelector("input")! : row;
  };
  useLayoutEffect(() => {
    const now = document.activeElement;
    if (shift.current) {
      shift.current = false;
      now?.scrollIntoView?.({ block: "nearest" });
    }
    if (wanted.current) {
      find(wanted.current)?.focus();
      wanted.current = undefined;
    } else if (had.current && (!now || now === document.body)) {
      const rows = nav.current!.querySelectorAll<HTMLElement>("[data-key]");
      // Gone altogether: its neighbour.
      (find(had.current.key) ?? rows[Math.min(had.current.place, rows.length - 1)])?.focus();
    }
    note();
  });
  // A hidden list that is asked for takes the keyboard.
  useLayoutEffect(() => {
    // Unless what is in it, as Activity or the filter, has taken it.
    if (over && !ui.renaming.peek() && !nav.current!.contains(document.activeElement)) {
      nav.current!.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
    }
  }, []);

  // A side and a bar are two lists: the keyboard goes from the one to the other.
  useLayoutEffect(() => {
    const list = nav.current!;
    if (carried !== undefined) (find(carried) ?? list.querySelector<HTMLElement>('[tabindex="0"]'))?.focus();
    carried = undefined;
    return () => {
      if (!list.contains(document.activeElement)) return;
      carried = itemOf(document.activeElement)?.dataset.key ?? "";
      queueMicrotask(() => (carried = undefined));
    };
  }, []);

  const layouts = () => workspace.online.peek() && model.layouts.peek();
  const sessions = () => model.sessions.peek();
  const holding = (tab: number) => sessions().find((s) => s.tabs.some((t) => t.tab === tab));
  const owner = (pane: number) => sessions().find((s) => s.tabs.some((t) => panesOf(t.root).includes(pane)));
  const rows = () => [...nav.current!.querySelectorAll<HTMLElement>('[role="treeitem"]')];

  /** A filter shows what it found, and folds nothing. */
  const filtering = () => !!ui.filter.peek()?.query.trim();
  const toggle = (key: string, open?: boolean) => {
    if (filtering()) return;
    if (key === "host") setPrefs({ folded: !(open ?? prefs.peek().folded) });
    else if (key === "idle") {
      setPrefs({ idle: open ?? !prefs.peek().idle });
      // What it unfolds goes above it: the keyboard stays in sight.
      if (nav.current?.contains(document.activeElement)) shift.current = true;
    }
    else {
      const next = new Set(shut);
      if (open ?? next.has(idOf(key))) next.delete(idOf(key));
      else next.add(idOf(key));
      setShut(next);
    }
  };

  const act = (row: HTMLElement) => {
    const key = row.dataset.key!;
    const id = idOf(key);
    if (key === "host") return bar ? row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })) : toggle(key);
    if (key === "idle") return toggle(key);
    if (key[0] === "s") return arrangement.show({ session: id });
    if (key[0] === "t") return arrangement.show({ session: holding(id)!.session, tab: id });
    arrangement.show({ session: owner(id)!.session, pane: id });
  };

  const rename = (key: string, back: boolean) => {
    if (!layouts() || (key[0] !== "s" && key[0] !== "t")) return;
    const what = key[0] === "s" ? { session: idOf(key) } : { tab: idOf(key) };
    ui.renaming.value = { ...what, list: true, back };
  };

  /** Puts a session, or a tab of its session, before or after another. */
  const reorder = (key: string, target: string, after: boolean) => {
    const id = idOf(key);
    const session = key[0] === "t" ? holding(id) : undefined;
    const ids = session ? session.tabs.map((t) => t.tab) : sessions().map((s) => s.session);
    const rest = ids.filter((other) => other !== id);
    const found = rest.indexOf(idOf(target));
    const index = found + (after ? 1 : 0);
    if (!layouts() || found < 0 || index === ids.indexOf(id)) return;
    if (session) void workspace.moveTab(id, session.session, index);
    else void workspace.moveSession(id, index);
  };
  /** The rows one can be put among. */
  const among = (key: string) => {
    const tabs = key[0] === "t" ? holding(idOf(key))?.tabs.map((t) => `t${t.tab}`) : undefined;
    return rows().filter((row) => (tabs ? tabs.includes(row.dataset.key!) : row.dataset.key![0] === key[0]));
  };

  const listItems = (): MenuItem[] => [
    {
      label: "Sessions on",
      items: SIDES.map((side) => ({
        label: side[0]!.toUpperCase() + side.slice(1),
        checked: side === prefs.peek().side,
        run: () => setPrefs({ side }),
      })),
    },
    { label: prefs.peek().hidden ? "Show sessions" : "Hide sessions", hint: shown("toggleList"), run: () => commands.toggleList.run() },
  ];
  const command = (id: CommandId): MenuItem => ({ label: commands[id].label, hint: shown(id), run: () => commands[id].run() });
  const items = (target: Element): MenuItem[] => {
    const key = itemOf(target)?.dataset.key;
    const id = key ? idOf(key) : 0;
    const renames = (label: string): MenuItem[] => (layouts() ? [{ label, hint: "F2", run: () => rename(key!, true) }] : []);
    switch (key?.[0]) {
      case "h":
        if (key !== "host") break;
        return [{ label: "Log out", run: () => link.logout() }, command("newSession"), command("keys"), ...listItems()];
      case "s":
        return [...(workspace.away({ session: id }) ? [{ label: "Dock back", run: () => workspace.dockBack({ session: id }) }] : []), ...renames("Rename"), { label: "End session", run: () => endSession(id) }, ...listItems()];
      case "t":
        return [
          windowItem(workspace, { tab: id }),
          ...renames("Rename tab"),
          ...(layouts()
            ? [{ label: "Close tab", run: () => void workspace.close(...panesOf(holding(id)?.tabs.find((t) => t.tab === id)?.root)) }]
            : []),
          ...listItems(),
        ];
      case "p":
        return [windowItem(workspace, { pane: id }), ...(layouts() ? [{ label: "Close pane", run: () => void workspace.close(id) }] : []), ...listItems()];
    }
    return [command("newSession"), command("keys"), ...listItems()];
  };
  const context = opener(items);

  const keydown = (event: KeyboardEvent) => {
    context.onKeyDown(event);
    const row = itemOf(event.target);
    // A menu and a name answer it themselves, and a drag is keys.ts's.
    if (event.key === "Escape" && !event.defaultPrevented && !(event.target as Element).matches("input")) {
      event.preventDefault();
      // From the eye of an Activity that has nothing to hold the keyboard.
      if (ui.activity.peek() && (event.target as Element).matches("[data-eye]")) return closeActivity(true);
      // The filter goes first.
      if (ui.filter.peek()) return closeFilter(false);
      return arrangement.focus(arrangement.focused.peek());
    }
    if (event.defaultPrevented || !row || (event.target as Element).matches("input") || event.ctrlKey || event.metaKey) return;
    const key = row.dataset.key!;
    const all = rows();
    const here = all.indexOf(row);
    const [back, on] = bar ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    const go = (to: HTMLElement | undefined) => to?.focus();
    if (event.altKey) {
      if (event.key !== back && event.key !== on) return;
      const peers = among(key);
      const other = peers[peers.indexOf(row) + (event.key === on ? 1 : -1)];
      if (other) reorder(key, other.dataset.key!, event.key === on);
    } else if (event.key === on) go(all[here + 1]);
    else if (event.key === back) go(all[here - 1]);
    else if (event.key === "Home") {
      // The host stays in sight as it is, wherever the list is scrolled to.
      nav.current!.querySelector(".rows, .strip")!.scrollTop = 0;
      go(all[0]);
    }
    else if (event.key === "End") go(all.at(-1));
    else if (!bar && event.key === "ArrowRight") {
      const expanded = row.getAttribute("aria-expanded");
      if (expanded === "false") toggle(key, true);
      else if (expanded === "true") go(all[here + 1]);
    } else if (!bar && event.key === "ArrowLeft") {
      const level = Number(row.getAttribute("aria-level"));
      if (row.getAttribute("aria-expanded") === "true" && !filtering()) toggle(key, false);
      else go(all.slice(0, here).findLast((r) => Number(r.getAttribute("aria-level")) < level));
    } else if (event.key === "F2") rename(key, true);
    else if (!bar && event.key === "/") commands.filter.run();
    // A button answers these itself; the host is none.
    else if (key === "host" && (event.key === "Enter" || event.key === " ")) {
      if (!event.repeat) act(row);
    } else if (event.key !== " " && [...event.key].length === 1) {
      const letter = event.key.toLocaleLowerCase();
      const name = (r: HTMLElement) => (r.querySelector(".name, h1")?.textContent ?? "").toLocaleLowerCase();
      go([...all.slice(here + 1), ...all.slice(0, here)].find((r) => name(r).startsWith(letter)));
    } else return;
    event.preventDefault();
  };

  const follow = () => {
    const row = itemOf(document.activeElement);
    if (row && nav.current?.contains(row)) setAt(row.dataset.key);
  };

  const leave = useLeave(nav, (from) => {
    // A row that was removed was not left: the next drawing hands it on.
    if (!from.isConnected) return;
    had.current = undefined;
    // A dialog opened from the list gives the keyboard back to it.
    if (ui.dialog.peek()) return;
    setAt(undefined);
    peek.value = false;
  });

  const pointerdown = (event: PointerEvent) => {
    leave.pressed();
    dragged.current = false;
    before.current = { current, at };
    // What the keyboard leaves is folded away only once the click is made.
    pointing.current = true;
    const press = (pressed.current = {});
    const over = () => {
      pointing.current = false;
      removeEventListener("pointerup", over);
      removeEventListener("pointercancel", over);
      follow();
      const done = () => {
        clearTimeout(unclicked);
        removeEventListener("click", done);
        // Another press since has its own end.
        if (pressed.current !== press) return;
        pressed.current = undefined;
        overdue.current?.();
        overdue.current = undefined;
      };
      const unclicked = setTimeout(done, CLICK_MS);
      addEventListener("click", done);
    };
    addEventListener("pointerup", over);
    addEventListener("pointercancel", over);
    const row = itemOf(event.target);
    const key = row?.dataset.key;
    if (event.button !== 0 || !key || (key[0] !== "s" && key[0] !== "t") || !layouts() || row!.classList.contains("naming")) return;
    const { clientX, clientY } = event;
    const peers = among(key);
    /** Where the pointer is: the row it would go by, and which side of it. */
    const under = (x: number, y: number) => {
      const other = itemOf(document.elementFromPoint(x, y));
      if (!other || other.dataset.key === key || !peers.some((p) => p.dataset.key === other.dataset.key)) return;
      const box = other.getBoundingClientRect();
      const after = bar ? x > box.left + box.width / 2 : y > box.top + box.height / 2;
      return { key: other.dataset.key!, after };
    };
    // A long list scrolls while the pointer is at its top or bottom, by the
    // frame, and only during a drag.
    const list = bar ? null : nav.current!.querySelector<HTMLElement>(".rows");
    const last = { x: 0, y: 0 };
    let frame = 0;
    const scroll = () => {
      frame = 0;
      if (!ui.drag.peek()) return;
      const box = list!.getBoundingClientRect();
      // Under the host, which stays at the top.
      const top = box.top + (list!.querySelector<HTMLElement>(".host")?.offsetHeight ?? 0);
      const by = last.y < top + EDGE ? -STEP : last.y > box.bottom - EDGE ? STEP : 0;
      const was = list!.scrollTop;
      list!.scrollTop += by;
      if (!by || list!.scrollTop === was) return;
      aim();
      frame = requestAnimationFrame(scroll);
    };
    const aim = () => {
      const line = under(last.x, last.y);
      const was = ui.drag.peek()?.line;
      if (!ui.drag.peek() || was?.key !== line?.key || was?.after !== line?.after) ui.drag.value = { line };
    };
    const move = (moved: PointerEvent) => {
      if (!moved.buttons) return stop();
      if (!dragged.current) {
        if (Math.hypot(moved.clientX - clientX, moved.clientY - clientY) < SLACK) return;
        dragged.current = true;
        // So that a release outside the window is heard.
        row!.setPointerCapture?.(event.pointerId);
      } else if (!ui.drag.peek()) return stop(); // Cancelled by Escape.
      last.x = moved.clientX;
      last.y = moved.clientY;
      aim();
      if (list) frame ||= requestAnimationFrame(scroll);
    };
    const up = (released: PointerEvent) => {
      const line = ui.drag.peek() && under(released.clientX, released.clientY);
      stop();
      if (line) reorder(key, line.key, line.after);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", stop);
      ui.drag.value = undefined;
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", stop);
  };

  const handlers = {
    onKeyDown: keydown,
    onContextMenu: context.onContextMenu,
    onPointerDown: pointerdown,
    onClick: (event: MouseEvent) => {
      // The second press of a double-click: the rows may not be where they were.
      if (event.detail > 1) return;
      // A drag's release. The keyboard's click counts no press, and is not it.
      if (event.detail && dragged.current) return void (dragged.current = false);
      const row = itemOf(event.target);
      const key = (first.current = row?.dataset.key);
      if (!row || row.classList.contains("naming")) return;
      if (/^[stp]/.test(key!)) {
        const was = before.current ?? { current, at };
        setHold({ current: was.current, rows: [was.at, key] });
      }
      before.current = undefined;
      act(row);
    },
    onDblClick: () => {
      const key = first.current;
      if (!key) return;
      // The click before it asked for a terminal's keyboard, which the name keeps.
      arrangement.take(arrangement.focused.peek());
      rename(key, false);
    },
    onFocusIn: (event: FocusEvent) => {
      note();
      if (pointing.current) return;
      const row = itemOf(event.target);
      setAt(row?.dataset.key);
      // Firefox leaves a row it gave the keyboard half in sight.
      row?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    },
    onFocusOut: leave.onFocusOut,
  };

  // A row that went while the keyboard was elsewhere, as under a dialog, holds
  // the Tab stop no longer, and no row is held unfolded for a keyboard that a
  // closed dialog gave to something else.
  const dialog = ui.dialog.value;
  useEffect(() => {
    if (!dialog && !nav.current?.contains(document.activeElement)) setAt(undefined);
  }, [dialog]);
  useLayoutEffect(() => setAt((key) => (key && !nav.current!.querySelector(`[data-key="${key}"]`) ? undefined : key)));

  const current = arrangement.current()?.session;
  /** Brings the current one into sight, and again once the keyboard has left. */
  useEffect(() => {
    if (!at && !hold) nav.current?.querySelector("[aria-current]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current, at, hold]);

  return { nav, handlers, menu, at, hold, shut, current, back: useRef((key: string) => void (wanted.current = key)).current };
}

/** What each session's state means for folding; drawn again only when that changes. */
export function useStates(views: readonly ReadonlySignal<View | undefined>[], made: readonly unknown[]): (State | undefined)[] {
  const held = useRef<{ made: readonly unknown[]; states: ReadonlySignal<string> }>(undefined);
  if (!held.current || held.current.made.some((item, i) => item !== made[i])) {
    held.current = { made, states: computed(() => views.map((view) => view.value?.state ?? "").join()) };
  }
  return held.current.states.value.split(",") as State[];
}

/** A row's key and its view. */
export type Keyed = readonly [string, ReadonlySignal<View | undefined>];

/**
 * The keys of the rows that read as another of their group does. One signal of
 * them all, so that a name that changes none of this draws one row.
 */
export function useRepeats(groups: readonly (readonly Keyed[])[]): ReadonlySet<string> {
  const held = useRef<{ made: readonly Keyed[]; keys: ReadonlySignal<string> }>(undefined);
  const made = groups.flat();
  if (!held.current || held.current.made.length !== made.length || made.some(([key, view], i) => held.current!.made[i]![0] !== key || held.current!.made[i]![1] !== view)) {
    const keys = computed(() =>
      groups
        .flatMap((group) => {
          const count = new Map<string | undefined, number>();
          for (const [, view] of group) count.set(view.value?.name, (count.get(view.value?.name) ?? 0) + 1);
          return group.flatMap(([key, view]) => (count.get(view.value?.name)! > 1 ? [key] : []));
        })
        .join(),
    );
    held.current = { made, keys };
  }
  return new Set(held.current.keys.value.split(","));
}
