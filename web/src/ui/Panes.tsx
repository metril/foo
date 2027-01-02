// The panes of the sessions shown, as one flat list placed by rectangles, so
// that no change of layout ever remounts a terminal; the gaps between them; and
// above them the tabs.
import { effect, untracked } from "@preact/signals";
import { useMemo, useRef } from "preact/hooks";
import { LEAF, ui } from "../commands.ts";
import type { Node, Session, Tab } from "../gen/foo_pb.ts";
import { steady, tabView } from "../model/status.ts";
import { find, type Gap, layout, prune, type Rect, reweigh, shifted, smallest } from "../model/tree.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { useMenu } from "./Menu.tsx";
import { PaneCard, type Terminals } from "./PaneCard.tsx";
import { Rename } from "./Rename.tsx";
import { windowItem } from "./rows.tsx";

interface Props {
  workspace: Workspace;
  host: { name: string; user: string } | undefined;
  terminals: Terminals;
  /** Said in the focused header: a window of its own has no host block to say it. */
  note?: string;
}

const percent = (part: number) => `${part * 100}%`;

export function Panes({ workspace, host, terminals, note }: Props) {
  const { arrangement, model } = workspace;
  const area = useRef<HTMLDivElement>(null);
  const shown = arrangement.shown.value;
  const sessions = model.sessions.value;
  const weights = workspace.weights.value;
  const moving = ui.moving.value;
  const renaming = ui.renaming.value;
  const bars = shown.map((entry) => ({ entry, session: sessions.find((s) => s.session === entry.session) }));

  const rects = new Map<number, Rect>();
  const gaps: { gap: Gap; full: Node; at: number }[] = [];
  // Two sessions beside each other have half of the width each.
  bars.forEach(({ entry, session }, i) => {
    const full = session?.tabs.find((t) => t.tab === entry.tab)?.root;
    let root = full ? reweigh(entry.root, full, weights) : entry.root;
    let previews = false;
    if (moving?.tab === entry.tab && full) {
      // Another client changed the tab: what was tried no longer fits it.
      if (prune(full, (pane) => model.panes.value.has(pane) && workspace.shows(pane)) === moving.base) (root = moving.tree), (previews = true);
      else queueMicrotask(() => ui.moving.peek() === moving && (ui.moving.value = undefined));
    }
    const placed = layout(root, previews || !full ? root : full);
    for (const [pane, r] of placed.panes) rects.set(pane, { ...r, x: (i + r.x) / shown.length, w: r.w / shown.length });
    if (full && !previews) for (const gap of placed.gaps) gaps.push({ gap, full, at: i });
  });

  return (
    <>
      {!workspace.own && bars.some(({ session }) => session && (session.tabs.length > 1 || session.tabs.some((t) => renaming && "tab" in renaming && !renaming.list && renaming.tab === t.tab))) && (
        <div class="bars">
          {bars.map(({ entry, session }) => (
            <nav key={entry.session} class="tabs" aria-label="Tabs">
              {session?.tabs.map((tab, i) => (
                <TabName key={tab.tab} workspace={workspace} session={session} tab={tab} number={i} chosen={tab.tab === entry.tab} />
              ))}
            </nav>
          ))}
        </div>
      )}
      {/* The key has the server's instance: one that numbers anew gets cards of its own. */}
      <div class="panes" ref={area}>
        {arrangement.mounted.value.map((pane) => (
          <PaneCard key={`${model.key.value}.${pane}`} note={note} pane={pane} rect={rects.get(pane)} workspace={workspace} host={host} terminals={terminals} />
        ))}
        {workspace.online.value && gaps.map(({ gap, full, at }) => (
          <GapLine key={`${gap.split}.${gap.index}`} workspace={workspace} gap={gap} full={full} at={at} of={shown.length} area={area} />
        ))}
      </div>
    </>
  );
}

/** Dragged, double-clicked to even its sides, or moved by the arrows. */
function GapLine({ workspace, gap, full, at, of, area }: {
  workspace: Workspace;
  gap: Gap;
  full: Node;
  at: number;
  of: number;
  area: { current: HTMLDivElement | null };
}) {
  const { split, down, rect, span, sides, total } = gap;
  const weights = () => workspace.weightsOf(split) ?? gap.weights;
  const sum = () => weights().reduce((a, b) => a + b, 0);
  /** The split's size along its direction, in pixels. */
  const pixels = () => {
    const box = area.current!.getBoundingClientRect();
    return span * (down ? box.height : box.width / of);
  };
  /** Moves the gap of `from` by `part` of the split. */
  const move = (from: readonly number[], part: number) => {
    const children = find(full, split);
    const size = pixels();
    const least = (side: number) => (size ? ((smallest(children[side]!, down, LEAF) / size) * total) / sum() : 0);
    workspace.resize(split, shifted(from, sides, (part * total) / sum(), [least(sides[0]), least(sides[1])]));
  };
  const start = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    const from = weights();
    const size = pixels();
    const origin = down ? event.clientY : event.clientX;
    /** What this drag has had the split be: anything else is another's doing. */
    const had = [from, workspace.weightsHeld(split) ?? from];
    let unwatch: (() => void) | undefined;
    const drag = (e: PointerEvent) => {
      // Let go where nothing said so.
      if (!e.buttons) stop();
      else if (size) {
        move(from, ((down ? e.clientY : e.clientX) - origin) / size);
        had.push(weights());
      }
    };
    const end = () => {
      removeEventListener("pointermove", drag);
      removeEventListener("pointerup", stop);
      removeEventListener("pointercancel", stop);
      unwatch?.();
      ui.resizing.value = undefined;
    };
    const stop = () => {
      end();
      workspace.flush();
    };
    addEventListener("pointermove", drag);
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
    ui.resizing.value = () => {
      end();
      workspace.resize(split, from);
      workspace.flush();
    };
    unwatch = effect(() => {
      void workspace.model.sessions.value;
      untracked(() => {
        const now = workspace.weightsHeld(split);
        if (now && had.some((w) => w.length === now.length && w.every((weight, i) => weight === now[i]))) return;
        end();
        workspace.unweigh(split);
      });
    });
  };
  const equal = () => {
    const now = weights();
    // Half the difference, as a part of the split.
    move(now, (now[sides[1]]! - now[sides[0]]!) / 2 / total);
  };
  const key = (event: KeyboardEvent) => {
    const step = { [down ? "ArrowUp" : "ArrowLeft"]: -0.02, [down ? "ArrowDown" : "ArrowRight"]: 0.02 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    move(weights(), step);
  };
  const before = weights();
  return (
    <div
      class={down ? "gap across" : "gap"}
      role="separator"
      tabIndex={0}
      aria-label="Resize panes"
      aria-orientation={down ? "horizontal" : "vertical"}
      aria-valuenow={Math.round((100 * before[sides[0]]!) / (before[sides[0]]! + before[sides[1]]!))}
      style={{ left: percent((at + rect.x) / of), top: percent(rect.y), width: down ? percent(rect.w / of) : undefined, height: down ? undefined : percent(rect.h) }}
      onPointerDown={start}
      onDblClick={equal}
      onKeyDown={key}
    />
  );
}

function TabName({ workspace, session, tab, number, chosen }: {
  workspace: Workspace;
  session: Session;
  tab: Tab;
  number: number;
  chosen: boolean;
}) {
  const { arrangement, model, seen } = workspace;
  const home = model.home.value;
  const view = useMemo(
    () => steady(() => tabView(tab, (id) => model.pane(id).value, (id) => seen.at(id), home)),
    [tab, home],
  ).value;
  const renaming = ui.renaming.value;
  const { opener, menu } = useMenu();
  if (!view) return null;
  if (renaming && "tab" in renaming && !renaming.list && renaming.tab === tab.tab) {
    return (
      <Rename
        label="Tab name"
        value={view.name}
        done={(name, byKey) => {
          ui.renaming.value = undefined;
          if (name !== undefined) void workspace.rename({ case: "tab", value: tab.tab }, name);
          if (byKey) arrangement.focus(arrangement.focused.peek());
        }}
      />
    );
  }
  const away = workspace.away({ tab: tab.tab });
  const its = opener(() => [windowItem(workspace, { tab: tab.tab })]);
  return (
    <>
      <button
        aria-current={chosen ? "true" : undefined}
        aria-label={away ? `${number} ${view.name}, own window` : undefined}
        title={away ? "own window" : undefined}
        onClick={() => arrangement.show({ session: session.session, tab: tab.tab })}
        {...its}
      >
        <span class="number">{number}</span> {view.name}
        {away && <Icon name="undock" />}
      </button>
      {menu}
    </>
  );
}
