// Finding a session, tab or pane: what there is, in the order it is offered,
// and what of it the typed words match.
import { computed, type ReadonlySignal } from "@preact/signals";
import type { PaneInfo } from "../gen/foo_pb.ts";
import type { HostModel } from "./host.ts";
import { type PaneView, panesOf, paneView, sessionView, type State, tabView } from "./status.ts";
import type { Look } from "./seen.ts";

export interface Hit {
  kind: "session" | "pane" | "tab";
  session: number;
  tab?: number;
  pane?: number;
  view: PaneView;
  /** Of a tab or pane, its session's name and folder; else nothing. */
  where: string;
  dir: string;
}

export interface Of {
  seen(pane: number): Look | undefined;
  /** Sessions alone, without their tabs and panes. */
  sessions?: boolean;
}

export const NEEDS: Record<State, string> = { needs: "needs you", working: "working", done: "done", idle: "" };

export const keyOf = ({ session, tab, pane }: Pick<Hit, "session" | "tab" | "pane">) =>
  pane !== undefined ? `p${pane}` : tab !== undefined ? `t${tab}` : `s${session}`;

// Most text is ASCII, and the mark of a path, which have no accents to take off.
const fold = (text: string) => (/[^\0-\x7f›]/.test(text) ? text.normalize("NFD").replace(/\p{M}/gu, "") : text).toLowerCase();

const wordsOf = (query: string) => fold(query).split(/\s+/).filter(Boolean);

/** What asks whether every word of `query` is in a text, ignoring case and accents. */
export function matcher(query: string): (text: string) => boolean {
  const words = wordsOf(query);
  return (text) => {
    const within = fold(text);
    return words.every((word) => within.includes(word));
  };
}

export const matches = (query: string, text: string) => matcher(query)(text);

/** What the words are looked for in. */
export const textOf = ({ name, folder, words, state }: Pick<PaneView, "name" | "folder" | "words" | "state">, where: string) =>
  `${name}\n${where}\n${folder}\n${words}\n${NEEDS[state]}`;

/**
 * What says how well `query` finds a row, the best first, and nothing for one
 * it does not find: its name exactly, by how it begins, by all its words, or
 * not without what else is looked in. The query is folded once, and each text
 * of a row once.
 */
export function finder(query: string): (view: Parameters<typeof textOf>[0], where: string) => number | undefined {
  const words = wordsOf(query);
  const asked = words.join(" ");
  return (view, where) => {
    // No word has a line's end in it, so the name can be folded apart.
    const name = fold(view.name);
    const rest = fold(textOf({ ...view, name: "" }, where));
    let named = true;
    for (const word of words) {
      if (name.includes(word)) continue;
      if (!rest.includes(word)) return;
      named = false;
    }
    return !asked || name === asked ? 0 : name.startsWith(asked) ? 1 : named ? 2 : 3;
  };
}

/**
 * Every session with its tabs and panes under it: those that need you first, a
 * password before all, then the latest used, and the current one last. A tab or
 * pane that is the only one of its kind says no more than what holds it.
 * `recent`: panes by how lately they had the focus, the current one first.
 */
function all(model: HostModel, recent: readonly number[], { seen, sessions }: Of): Hit[] {
  const home = model.home.value;
  const info = (pane: number) => model.pane(pane).value;
  const used = new Map(recent.map((pane, i) => [pane, i]));
  const current = recent[0];
  // Each pane is looked at once, for itself and for what holds it.
  const made = new Map<PaneInfo, PaneView>();
  const viewOf = (pane: PaneInfo, look: Look | undefined) => {
    let view = made.get(pane);
    if (!view) made.set(pane, (view = paneView(pane, look, home)));
    return view;
  };
  /** The one that holds the current pane goes last. */
  const last = <T>(list: readonly T[], holds: (item: T) => boolean) => [...list].sort((a, b) => Number(holds(a)) - Number(holds(b)));

  const groups = model.sessions.value.flatMap((session) => {
    const view = sessionView(session, info, seen, home, undefined, viewOf);
    if (!view) return [];
    const panes = session.tabs.flatMap((tab) => panesOf(tab.root));
    const here = current !== undefined && panes.includes(current);
    const urgency = view.state !== "needs" ? 2 : info(view.pane)?.asksSecret ? 0 : 1;
    const lately = Math.min(Infinity, ...panes.map((pane) => used.get(pane) ?? Infinity));
    return [{ session, view, here, urgency, lately }];
  });
  groups.sort((a, b) => Number(a.here) - Number(b.here) || a.urgency - b.urgency || (a.lately === b.lately ? 0 : a.lately - b.lately));

  return groups.flatMap(({ session, view }) => {
    const id = session.session;
    const found: Hit[] = [{ kind: "session", session: id, view, where: "", dir: "" }];
    if (sessions) return found;
    const held = { where: view.name, dir: view.folder };
    for (const tab of last(session.tabs, (tab) => panesOf(tab.root).includes(current!))) {
      if (session.tabs.length > 1) {
        const of = tabView(tab, info, seen, home, undefined, viewOf);
        if (of) found.push({ kind: "tab", session: id, tab: tab.tab, view: of, ...held });
      }
      const panes = panesOf(tab.root);
      if (panes.length < 2) continue;
      for (const pane of last(panes, (pane) => pane === current)) {
        const of = info(pane);
        if (of) found.push({ kind: "pane", session: id, tab: tab.tab, pane, view: viewOf(of, seen(pane)), ...held });
      }
    }
    return found;
  });
}

export function hits(model: HostModel, query: string, recent: readonly number[], view: Of): Hit[] {
  const found = all(model, recent, view);
  if (!query.trim()) return found;
  const find = finder(query);
  // Each is ranked once, not at every comparison.
  return found
    .flatMap((hit) => {
      const rank = find(hit.view, hit.where);
      return rank === undefined ? [] : [[rank, hit] as const];
    })
    .sort((a, b) => a[0] - b[0])
    .map(([, hit]) => hit);
}

/**
 * How many sessions need you. Each pane is looked at by itself, so that an
 * event of one does not work out all of them again.
 */
export function needing(model: HostModel, seen: Of["seen"]): ReadonlySignal<number> {
  let held = new Map<number, ReadonlySignal<boolean>>();
  return computed(() => {
    const now = new Map<number, ReadonlySignal<boolean>>();
    const needs = (pane: number) => {
      let one = held.get(pane);
      one ??= computed(() => {
        const info = model.pane(pane).value;
        return !!info && paneView(info, seen(pane), "").state === "needs";
      });
      now.set(pane, one);
      return one.value;
    };
    // Every pane is read, so that each stays subscribed.
    const count = model.sessions.value.filter((s) => s.tabs.flatMap((tab) => panesOf(tab.root)).map(needs).includes(true)).length;
    held = now;
    return count;
  });
}

/** The next pane after `from` that needs you, in the list's order, and round. */
export function nextNeeding(model: HostModel, seen: Of["seen"], from: number): { session: number; tab: number; pane: number } | undefined {
  const panes = model.sessions.value.flatMap(({ session, tabs }) =>
    tabs.flatMap(({ tab, root }) => panesOf(root).map((pane) => ({ session, tab, pane }))),
  );
  const at = panes.findIndex((p) => p.pane === from);
  return [...panes.slice(at + 1), ...panes.slice(0, at + 1)].find(({ pane }) => {
    const info = model.panes.value.get(pane);
    return !!info && paneView(info, seen(pane), "").state === "needs";
  });
}
