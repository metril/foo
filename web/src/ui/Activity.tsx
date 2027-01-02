// Activity: the sessions that need you, are working or are done, newest first.
// In place of a list on a side; by a bar, a panel with a filter of its own.
import type { ReadonlySignal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { closeActivity, commands, shown, ui } from "../commands.ts";
import { peek } from "../list.ts";
import { matcher, textOf } from "../model/rank.ts";
import { Ages, type State } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { useLeave } from "./leave.ts";
import { useViews, type View } from "./rows.tsx";

const HEADINGS: Partial<Record<State, string>> = { needs: "Needs you", working: "Working", done: "Done" };
const ORDER: Record<State, number> = { needs: 0, working: 1, done: 2, idle: 3 };

/** The eye, in the tools of a list, with a dot while something needs you. */
export function Eye({ needs }: { needs: number }) {
  return (
    <button
      class="icon eye"
      data-eye
      aria-label={needs ? `Activity, ${needs} ${needs === 1 ? "needs" : "need"} you` : "Activity"}
      aria-pressed={!!ui.activity.value}
      title={`Activity (${shown("activity")})`}
      // The keyboard stays where it is, so that a press on it closes what it opened.
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => commands.activity.run()}
    >
      <Icon name="eye" />
      {needs > 0 && <span class="dot" />}
    </button>
  );
}

export function Find() {
  return (
    <button
      class="icon"
      aria-label={commands.picker.label}
      title={`${commands.picker.label} (${shown("picker")})`}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => commands.picker.run()}
    >
      <Icon name="search" />
    </button>
  );
}

interface Item {
  session: number;
  view: View;
  /** Where it is listed, which stays while the list is held. */
  under: State;
}

const items = (root: Element) => [...root.querySelectorAll<HTMLElement>(".act")];

export function Activity({ workspace, panel }: { workspace: Workspace; panel?: "top" | "bottom" }) {
  const { arrangement, model } = workspace;
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const views = useViews(workspace);
  const ages = useMemo(() => new Ages(() => model.clock()), []);
  useLayoutEffect(() => () => ages.dispose(), []);
  /** The pointer or the keyboard is in it. */
  const [over, setOver] = useState(false);
  const [within, setWithin] = useState(false);
  const [query, setQuery] = useState("");
  /** The item that takes the Tab key. */
  const [at, setAt] = useState<number>();
  const order = useRef<Item[]>([]);

  const now = new Map<number, View>();
  const shown = new Map<number, ReadonlySignal<View | undefined>>();
  for (const session of model.sessions.value) {
    const signal = views.session(session);
    const view = signal.value;
    if (!view) continue;
    now.set(session.session, view);
    shown.set(session.session, signal);
  }
  const fresh = [...now]
    .flatMap(([session, view]): Item[] => (view.state === "idle" ? [] : [{ session, view, under: view.state }]))
    // A password, which has no time, is before all that asks.
    .sort((a, b) => ORDER[a.under] - ORDER[b.under] || (b.view.since ?? Infinity) - (a.view.since ?? Infinity) || 0);
  if (over || within) {
    // Nothing moves: what is new goes last, and what is gone leaves its place.
    const listed = new Set(order.current.map((item) => item.session));
    order.current = [
      ...order.current.flatMap((item) => {
        const view = now.get(item.session);
        return view ? [{ ...item, view }] : [];
      }),
      ...fresh.filter((item) => !listed.has(item.session)),
    ];
  } else order.current = fresh;

  const match = matcher(query);
  const list = order.current.filter(({ view }) => match(textOf(view, "")));
  const stop = list.some((item) => item.session === at) ? at : list[0]?.session;
  const needing = fresh.filter((item) => item.under === "needs").length;
  // Said once, as it opens: not at each change.
  const [label] = useState(() => (needing ? `Activity, ${needing} ${needing === 1 ? "needs" : "need"} you` : "Activity"));

  /** What takes the keyboard with no item: on a side, what shows that it has it. */
  const bare = () => field.current ?? root.current!.closest(".sidebar")?.querySelector<HTMLElement>("[data-eye]") ?? root.current!;
  useLayoutEffect(() => (items(root.current!)[0] ?? bare()).focus(), []);
  /** Where the keyboard was, should its item go: kept as it is given. */
  const had = useRef(-1);
  const note = () => {
    if (root.current?.contains(document.activeElement)) had.current = items(root.current).indexOf(document.activeElement as HTMLElement);
  };
  useLayoutEffect(() => {
    const now = document.activeElement;
    if (had.current >= 0 && (!now || now === document.body)) {
      const all = items(root.current!);
      (all[Math.min(had.current, all.length - 1)] ?? bare()).focus();
    }
    note();
  });
  // A panel goes as the person goes elsewhere.
  useLayoutEffect(() => {
    if (!panel) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!root.current!.contains(target) && !target.closest("[data-eye]")) closeActivity(false);
    };
    addEventListener("pointerdown", outside, true);
    return () => removeEventListener("pointerdown", outside, true);
  }, [panel]);

  const current = arrangement.current()?.session;
  // The same from one drawing to the next, so that an event draws one row.
  const go = useRef((session: number, pane: number) => {
    if (!model.sessions.peek().some((s) => s.session === session) || !model.panes.peek().has(pane)) return;
    // A panel is done with; a list on a side stays.
    if (panel) closeActivity(false);
    peek.value = false;
    arrangement.show({ session, pane });
  }).current;

  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    const all = items(root.current!);
    const typing = event.target === field.current;
    const here = all.indexOf(event.target as HTMLElement);
    const to = (item: HTMLElement | undefined) => (item ?? field.current)?.focus();
    if (event.key === "Escape") closeActivity(true);
    else if (event.key === "ArrowDown") to(typing ? all[0] : (all[here + 1] ?? (panel ? undefined : all[here])));
    else if (event.key === "ArrowUp") to(typing ? all.at(-1) : (all[here - 1] ?? (panel ? undefined : all[here])));
    else if (typing && event.key === "Enter") all[0]?.click();
    else if (typing) return;
    else if (event.key === "Home") all[0]?.focus();
    else if (event.key === "End") all.at(-1)?.focus();
    else if (field.current && event.key === "/") field.current.focus();
    else {
      // What else is typed goes into the field.
      if (event.key.length === 1 && event.key !== " ") field.current?.focus();
      return;
    }
    event.preventDefault();
  };

  const leave = useLeave(root, (from) => {
    // An item that was removed was not left.
    if (!from.isConnected) return;
    had.current = -1;
    setWithin(false);
    if (panel && !document.activeElement?.closest("[data-eye]")) closeActivity(false);
  });

  return (
    <div
      ref={root}
      class={panel ? `activity panel ${panel}` : "activity"}
      role="group"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={keydown}
      onPointerEnter={() => setOver(true)}
      onPointerLeave={() => setOver(false)}
      onPointerDown={leave.pressed}
      onFocusIn={() => {
        note();
        setWithin(true);
      }}
      onFocusOut={leave.onFocusOut}
    >
      <div class="acts">
        {list.map(({ session, under }, i) => (
          <ActRow
            key={session}
            session={session}
            view={shown.get(session)!}
            under={under}
            heading={list[i - 1]?.under !== under}
            ages={ages}
            stop={session === stop}
            current={current === session}
            focus={setAt}
            go={go}
          />
        ))}
      </div>
      {panel && (
        <div class="filter">
          <Icon name="filter" />
          <input
            ref={field}
            aria-label="Filter Activity"
            placeholder="Filter"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            value={query}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          {query && (
            <button
              class="icon clear"
              aria-label="Clear the filter"
              title="Clear the filter"
              onClick={() => {
                setQuery("");
                field.current!.focus();
              }}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface RowProps {
  session: number;
  /** Read here, so that the row is drawn only when it changes. */
  view: ReadonlySignal<View | undefined>;
  under: State;
  heading: boolean;
  ages: Ages;
  stop: boolean;
  current: boolean;
  focus(session: number): void;
  go(session: number, pane: number): void;
}

function ActRow({ session, view: shown, under, heading, ages, stop, current, focus, go }: RowProps) {
  const view = shown.value;
  if (!view) return null;
  return (
    <div class="entry">
      {heading && <h2>{HEADINGS[under]}</h2>}
      <button
        class={`act ${view.state}`}
        data-session={session}
        tabIndex={stop ? 0 : -1}
        aria-current={current ? "true" : undefined}
        onFocus={() => focus(session)}
        onClick={() => go(session, view.pane!)}
      >
        <span class="tile">
          <Icon name={view.icon} />
        </span>
        <span class="what">
          <span class="name" dir="auto">{view.name}</span>
          <span class="sub path">
            <bdi dir="ltr">{view.folder}</bdi>
          </span>
          {view.text && <span class="text" dir="auto">{view.text}</span>}
        </span>
        <span class="when">
          {/* Under another heading, its own word says how it is doing. */}
          {view.state !== under && view.words && <span class="state">{view.words}</span>}
          {view.since !== undefined && <Age ages={ages} since={view.since} />}
        </span>
      </button>
    </div>
  );
}

function Age({ ages, since }: { ages: Ages; since: number }) {
  return <>{ages.of(since)}</>;
}
