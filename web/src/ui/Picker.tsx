// The picker: a field and what it finds, as a combobox and its list. The order
// is the one it opened with, so that nothing moves under the pointer or the
// highlight: an event changes a row's word and colour, and new ones go last.
import type { ReadonlySignal } from "@preact/signals";
import { untracked } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { giveBack, inOwnWindow, mac, ui, where } from "../commands.ts";
import { peek } from "../list.ts";
import { type Hit, hits, finder, keyOf } from "../model/rank.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { useRepeats, useViews, type View } from "./rows.tsx";

/** As many as have a number to jump by. */
const JUMPS = 9;

type Entry = Pick<Hit, "kind" | "session" | "tab" | "pane" | "where" | "dir">;

export function Picker({ workspace }: { workspace: Workspace }) {
  const dialog = ui.dialog.value;
  return dialog?.kind === "picker" ? <Open workspace={workspace} sessions={dialog.sessions} /> : null;
}

function Open({ workspace, sessions }: { workspace: Workspace; sessions: boolean }) {
  const { arrangement, model, seen } = workspace;
  const ref = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  /** What is to be done once the dialog is closed, in place of going back. */
  const chosen = useRef<() => void>(undefined);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState<string>();
  /** The highlight's place, which stands if its row goes. */
  const place = useRef(0);
  /** The press began outside, on the backdrop. */
  const outside = useRef(false);
  /** The keys moved the highlight, which the list follows. */
  const follow = useRef(false);

  const views = useViews(workspace);
  const order = useRef<Entry[]>([]);
  // Only sessions, tabs and splits change what there is to pick.
  const told = model.sessions.value;
  const entries = useMemo(
    () =>
      untracked(() => {
        const now = new Map(
          hits(model, "", arrangement.recentPanes(), { sessions, seen: (pane) => seen.at(pane) }).map((hit) => [keyOf(hit), hit]),
        );
        const kept = order.current.flatMap((entry) => {
          const still = now.get(keyOf(entry));
          now.delete(keyOf(entry));
          return still ?? [];
        });
        return (order.current = [...kept, ...now.values()]);
      }),
    [told],
  );

  const viewOf = ({ session, tab, pane }: Entry): ReadonlySignal<View | undefined> | undefined => {
    const found = told.find((s) => s.session === session);
    if (!found) return;
    if (pane !== undefined) return views.pane(pane);
    if (tab === undefined) return views.session(found);
    const of = found.tabs.find((t) => t.tab === tab);
    return of && views.tab(of);
  };
  const all = entries.map((entry) => ({ entry, key: keyOf(entry), view: viewOf(entry) }));
  // Ranked as the words change, and only then: a row that is found keeps its
  // place, so that none moves under the highlight, and what is new goes last.
  const ranked = useRef<{ query: string; keys: string[] }>(undefined);
  const found = useMemo(() => {
    const find = finder(query);
    const kept = ranked.current?.query === query ? ranked.current.keys : [];
    const held = new Set(kept);
    const fresh = all
      .flatMap(({ entry, key, view }) => {
        const now = held.has(key) ? undefined : view?.peek();
        const rank = now && find(now, entry.where);
        return rank === undefined ? [] : [[key, rank] as const];
      })
      .sort((a, b) => a[1] - b[1])
      .map(([key]) => key);
    ranked.current = { query, keys: [...kept, ...fresh] };
    return ranked.current.keys;
  }, [query, entries]);
  const byKey = new Map(all.map((row) => [row.key, row]));
  const rows = found.flatMap((key) => {
    const row = byKey.get(key);
    return row?.view?.peek() ? [row] : [];
  });
  const same = useRepeats(
    (["session", "tab", "pane"] as const).map((kind) => rows.filter((row) => row.entry.kind === kind).map((row) => [row.key, row.view!] as const)),
  );

  const listed = rows.findIndex((row) => row.key === at);
  const here = listed >= 0 ? listed : at === undefined ? 0 : Math.max(0, Math.min(place.current, rows.length - 1));
  place.current = here;
  const highlighted = rows[here]?.key;
  // A row is indented under its session, and its tab, only while it follows them.
  const above = { session: -1, tab: -1 };
  const under = rows.map(({ entry: { kind, session, tab } }) => {
    if (kind === "session") Object.assign(above, { session, tab: -1 });
    else if (session !== above.session) Object.assign(above, { session: -1, tab: -1 });
    const held = kind !== "session" && session === above.session;
    const tabbed = kind === "pane" && held && tab === above.tab;
    if (kind === "tab" && held) above.tab = tab!;
    return { held, tabbed };
  });

  const close = () => void (ui.dialog.value = undefined);
  const choose = (key: string | undefined, beside = false) => {
    const entry = rows.find((row) => row.key === key)?.entry;
    // Gone in the same moment: the picker stays, without it.
    if (!entry || !model.sessions.peek().some((s) => s.session === entry.session)) return;
    const { session, tab, pane } = entry;
    if (pane !== undefined && !where(pane)) return;
    chosen.current = () => {
      peek.value = false;
      if (beside) arrangement.beside(session);
      if (!beside || tab !== undefined) arrangement.show({ session, tab, pane });
    };
    close();
  };

  useLayoutEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    const box = ref.current!;
    box.showModal();
    field.current!.focus();
    return () => {
      // While it is still modal, nothing outside it can take the focus.
      box.close();
      if (chosen.current) chosen.current();
      else giveBack(from);
    };
  }, []);
  useLayoutEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    document.getElementById(`hit-${highlighted}`)?.scrollIntoView?.({ block: "nearest" });
  });

  const move = (by: number) => {
    if (!rows.length) return;
    follow.current = true;
    setAt(rows[(here + by + rows.length) % rows.length]!.key);
  };
  const keydown = (event: KeyboardEvent) => {
    // Composed text is the input method's, and so is the Return that confirms
    // it, of which Safari says only that it was 229.
    if (event.isComposing || event.keyCode === 229) return;
    const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
    // A Mac's browser keeps ⌘ and a number in a tab, so Option serves there too.
    const jumps = mac ? event.metaKey || event.altKey : event.altKey;
    const step =
      event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")
        ? 1
        : event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")
          ? -1
          : 0;
    if (step) move(step);
    else if (event.key === "Escape") close();
    else if (event.key === "Enter") {
      if (!event.repeat) choose(highlighted, event.metaKey || event.ctrlKey);
    } else if (digit && jumps && !event.ctrlKey && !event.shiftKey) choose(rows[Number(digit) - 1]?.key);
    else return;
    event.preventDefault();
  };
  const jump = !mac ? "Alt+" : inOwnWindow() ? "⌘" : "⌥";
  const title = sessions ? "Go to a session" : "Go to a session or pane";

  return (
    <dialog
      class="picker"
      ref={ref}
      aria-label={title}
      onClose={() => ref.current && close()}
      // A press on the backdrop, which is no part of what is in it, closes it
      // at its click: gone any sooner, the release would reach what is below.
      onPointerDown={(event) => {
        outside.current = event.target === ref.current;
        if (outside.current) event.preventDefault();
      }}
      onClick={(event) => outside.current && event.target === ref.current && close()}
    >
      {/* The keyboard stays in the field. */}
      <div onPointerDown={(event) => event.target !== field.current && event.preventDefault()}>
        <div class="find">
          <Icon name="search" />
          <input
            ref={field}
            role="combobox"
            aria-label={title}
            aria-expanded="true"
            aria-controls="hits"
            aria-autocomplete="list"
            aria-activedescendant={highlighted && `hit-${highlighted}`}
            placeholder={title}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            value={query}
            onKeyDown={keydown}
            onInput={(event) => {
              setAt(undefined);
              place.current = 0;
              follow.current = true;
              setQuery(event.currentTarget.value);
            }}
          />
          <button class="icon" aria-label="Close" title="Close (Esc)" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        <div
          id="hits"
          class="hits"
          role="listbox"
          aria-label={sessions ? "Sessions" : "Sessions and panes"}
        >
          {rows.map(({ entry, key, view }, i) => {
            const { held, tabbed } = under[i]!;
            return (
              <HitRow
                key={key}
                of={key}
                view={view!}
                depth={Number(held) + Number(tabbed)}
                holder={entry.where}
                where={held || tabbed ? "" : entry.where}
                dir={entry.dir}
                same={same.has(key)}
                chosen={key === highlighted}
                number={i < JUMPS ? `${jump}${i + 1}` : ""}
                over={setAt}
                choose={choose}
              />
            );
          })}
        </div>
        <p class="hint">
          <span>↑ ↓ move</span>
          <span>Return go</span>
          <span>{`${jump}1 to ${jump}9 jump`}</span>
          <span>{`${mac ? "⌘" : "Ctrl+"}Return open beside`}</span>
          <span>Esc close</span>
        </p>
      </div>
    </dialog>
  );
}

interface HitProps {
  of: string;
  view: ReadonlySignal<View | undefined>;
  depth: number;
  /** Of a tab or pane listed by itself, its session and that one's folder. */
  where: string;
  dir: string;
  /** The session's name, which a row indented under it leaves to be heard. */
  holder: string;
  same: boolean;
  chosen: boolean;
  number: string;
  over(key: string): void;
  choose(key: string, beside: boolean): void;
}

function HitRow({ of, view, depth, where, dir, holder, same, chosen, number, over, choose }: HitProps) {
  const now = view.value;
  if (!now) return null;
  // A session says its folder, which also tells two of a name apart.
  const session = of.startsWith("s");
  const tail = !session && same ? (now.folder.split("/").filter(Boolean).at(-1) ?? now.folder) : "";
  const path = session ? now.folder : [where && `${dir} › ${where}`, tail].filter(Boolean).join(" · ");
  return (
    <div
      id={`hit-${of}`}
      class={`hit ${now.state}`}
      role="option"
      aria-selected={chosen}
      // A row indented under its session says which, folder or none.
      aria-label={[now.name, path, where ? "" : holder, now.words].filter(Boolean).join(", ")}
      style={depth ? { paddingLeft: `${12 + 22 * depth}px` } : undefined}
      // Only where the pointer moves: a list that scrolls under it changes nothing.
      onPointerMove={() => chosen || over(of)}
      onClick={(event) => choose(of, event.metaKey || event.ctrlKey)}
    >
      <span class="tile">
        <Icon name={now.icon} />
      </span>
      <span class="name" dir="auto">{now.name}</span>
      {/* Cut from the left, where a path says least. */}
      <span class="sub path">
        <bdi dir="ltr">{path}</bdi>
      </span>
      <span class="state">{now.words}</span>
      <kbd>{number}</kbd>
    </div>
  );
}
