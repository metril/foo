// The list on the left or right: the host's block, then a row for each of its
// sessions, and below the shown one its tabs and panes.
import type { ComponentChildren } from "preact";
import { untracked } from "@preact/signals";
import { useEffect, useMemo, useRef } from "preact/hooks";
import { shown, ui } from "../commands.ts";
import type { Link } from "../link/link.ts";
import { prefs, setPrefs, WIDTH, widthWithin } from "../list.ts";
import { hits, keyOf } from "../model/rank.ts";
import { panesOf } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Activity, Eye, Find } from "./Activity.tsx";
import { Filter } from "./Filter.tsx";
import { Icon } from "./icons.tsx";
import { Row, type Keyed, useRepeats, useStates, useTree, useViews } from "./rows.tsx";

/** With more sessions than this, the idle ones fold into one row. */
const MANY = 6;
/** This long after the last arrow key, the width is taken to be chosen. */
const SETTLED_MS = 200;

export function SessionList({ link, workspace, over, needs }: { link: Link; workspace: Workspace; over: boolean; needs: number }) {
  const { model } = workspace;
  const host = link.host.value;
  const lost = link.state.value !== "online";
  const { side, width, folded, idle } = prefs.value;
  const { nav, handlers, menu, at, hold, shut, current, back } = useTree(workspace, link, { bar: false, over });
  const views = useViews(workspace);
  const sessions = model.sessions.value;
  const focused = workspace.arrangement.focused.value;
  const each = sessions.map((s) => views.session(s, s.session === current ? focused : undefined));
  const many = sessions.length > MANY;
  // Read only where it decides something, so that a short list is not drawn for it.
  const states = useStates(many || folded ? each : [], [sessions, model.home.value, current === undefined ? 0 : focused, many || folded]);
  const renaming = ui.renaming.value;
  const drag = ui.drag.value;
  const query = ui.filter.value?.query.trim() ?? "";
  // Found as the words or the rows change: a state that changes moves nothing.
  const matched = useMemo(
    () =>
      query
        ? untracked(() => new Set(hits(model, query, [], { seen: (pane) => workspace.seen.at(pane) }).map(keyOf)))
        : undefined,
    [query, sessions],
  );
  /** Whether the words found this session, or something in it. */
  const holds = (i: number) => {
    const { session, tabs } = sessions[i]!;
    return matched!.has(`s${session}`) || tabs.some((t) => matched!.has(`t${t.tab}`) || panesOf(t.root).some((p) => matched!.has(`p${p}`)));
  };

  const named = (id: number) => renaming && "session" in renaming && renaming.session === id;
  /** Shown whatever is folded: where the keyboard or a name is. */
  const kept = (i: number) => {
    const { session, tabs } = sessions[i]!;
    const holds = (key: string) => at === key || !!hold?.rows.includes(key);
    return named(session) || holds(`s${session}`) || tabs.some((t) => holds(`t${t.tab}`) || panesOf(t.root).some((p) => holds(`p${p}`)));
  };
  /** Shown, or just left by a click that may be a double one. */
  const shownNow = (id: number) => id === current || id === hold?.current;
  const calm = !folded && many ? sessions.flatMap((_, i) => (states[i] === "idle" ? [i] : [])) : [];
  // One row in place of one would say less. Whether there is one takes no
  // account of the shown session or the keyboard, which a press changes.
  const folds = calm.length > 1 ? calm.filter((i) => !shownNow(sessions[i]!.session) && !kept(i)) : [];
  const visible = sessions.map((_, i) =>
    matched ? holds(i) : folded ? states[i] === "needs" || kept(i) : idle || !folds.includes(i),
  );

  const keys = sessions.flatMap((s, i) => (visible[i] ? [`s${s.session}`] : []));
  /** The one row that takes the Tab key. */
  const stop = (matched && at && !keys.includes(at) ? undefined : at) ?? (keys.includes(`s${current}`) ? `s${current}` : "host");
  const common = (key: string) => ({
    workspace,
    of: key,
    stop: stop === key,
    line: drag?.line?.key === key ? (drag.line.after ? ("after" as const) : ("before" as const)) : undefined,
    back,
  });

  /** A session with more than one pane shows them while it is the shown one. */
  const inside = (i: number) => {
    const { session, tabs } = sessions[i]!;
    // What the filter found in it is unfolded, shown or not.
    if (matched) return tabs.some((t) => matched.has(`t${t.tab}`) || panesOf(t.root).some((p) => matched.has(`p${p}`)));
    return shownNow(session) && (tabs.length > 1 || panesOf(tabs[0]?.root).length > 1);
  };
  const folding = (i: number) => !matched && shut.has(sessions[i]!.session);
  // A tab's only pane has no row: it would say the tab's name again.
  const paneRows = (i: number) =>
    !inside(i) || folding(i)
      ? []
      : sessions[i]!.tabs.flatMap((tab) => {
          const panes = panesOf(tab.root);
          return panes.length < 2 ? [] : panes.map((pane): Keyed => [`p${pane}`, views.pane(pane)]);
        });
  const same = useRepeats([sessions.map((s, i): Keyed => [`s${s.session}`, each[i]!]), ...sessions.map((_, i) => paneRows(i))]);

  const list: ComponentChildren[] = [];
  sessions.forEach((session, i) => {
    if (!visible[i]) return;
    const id = session.session;
    const panes = session.tabs.map((tab) => panesOf(tab.root));
    const several = session.tabs.length > 1;
    const open = inside(i) && !folding(i);
    list.push(
      <Row
        key={`s${id}`}
        {...common(`s${id}`)}
        kind="session"
        id={id}
        view={each[i]!}
        level={2}
        current={id === current}
        expanded={inside(i) ? open : undefined}
        same={same.has(`s${id}`)}
        drop={!!drag?.over && "session" in drag.over && drag.over.session === id}
        renaming={!!named(id)}
      />,
    );
    if (!open) return;
    session.tabs.forEach((tab, t) => {
      const found = (pane: number) => !matched || matched.has(`p${pane}`);
      if (matched && !matched.has(`t${tab.tab}`) && !panes[t]!.some((p) => matched.has(`p${p}`))) return;
      if (several) {
        const key = `t${tab.tab}`;
        const naming = !!renaming && "tab" in renaming && !!renaming.list && renaming.tab === tab.tab;
        list.push(<Row key={key} {...common(key)} kind="tab" id={tab.tab} view={views.tab(tab)} level={3} renaming={naming} />);
      }
      if (panes[t]!.length < 2) return;
      for (const pane of panes[t]!.filter(found)) {
        list.push(<Row key={`p${pane}`} {...common(`p${pane}`)} kind="pane" id={pane} view={views.pane(pane)} level={several ? 4 : 3} same={same.has(`p${pane}`)} />);
      }
    });
  });

  // At the end, whatever is shown or has the keyboard: a row that moved as
  // another was pressed would not be clicked.
  if (folds.length && !matched) {
    list.push(
      <button class="row fold" role="treeitem" key="idle" data-key="idle" aria-level={2} aria-expanded={idle} tabIndex={stop === "idle" ? 0 : -1}>
        <Icon name={idle ? "chevronDown" : "chevronRight"} />
        <span class="name">{`${folds.length} idle`}</span>
      </button>,
    );
  }

  const resize = (to: number, save = true) => setPrefs({ width: widthWithin(to) }, save);
  /** The panes' sizes are told once the width is chosen. */
  const { streams } = workspace;
  const settled = useRef<ReturnType<typeof setTimeout>>(undefined);
  const release = () => {
    clearTimeout(settled.current);
    streams.hold(false);
  };
  useEffect(() => release, []);
  /** Which way widens. */
  const out = side === "right" ? -1 : 1;
  const widen = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const from = nav.current!.getBoundingClientRect().width;
    const x = event.clientX;
    const move = (moved: PointerEvent) => {
      if (!moved.buttons) return end();
      streams.hold(true);
      resize(from + out * (moved.clientX - x), false);
    };
    const end = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      resize(prefs.peek().width);
      release();
    };
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
  };

  return (
    <nav
      ref={nav}
      class={`sidebar ${side}${over ? " over" : ""}${lost || !link.serverUp.value ? " lost" : ""}`}
      style={{ "--list": `${width}px` }}
      aria-label="Sessions"
      tabIndex={-1}
      {...handlers}
    >
      <div class="tools">
        <Eye needs={needs} />
        <Find />
        <button class="icon" aria-label="New session" title={`New session (${shown("newSession")})`} disabled={lost} onClick={() => void workspace.create()}>
          <Icon name="plus" />
        </button>
      </div>
      {ui.activity.value ? (
        <>
          {/* The host's block, which says these, is not there meanwhile. */}
          {lost ? (
            <p class="said">Reconnecting…</p>
          ) : (
            link.error.value && (
              <p class="said error" role="alert" title={link.error.value}>{link.error.value}</p>
            )
          )}
          <Activity workspace={workspace} />
        </>
      ) : (
        <>
          <div class="rows" role="tree" aria-label="Sessions">
            <div class="host" role="treeitem" data-key="host" aria-level={1} aria-expanded={!folded} tabIndex={stop === "host" ? 0 : -1}>
              <span class="tile">
                <Icon name="server" />
              </span>
              <div>
                <h1 dir="auto" title={host?.name}>{host?.name}</h1>
                {!lost && link.error.value ? (
                  <p class="error" role="alert" title={link.error.value}>{link.error.value}</p>
                ) : (
                  <p>{lost ? "Reconnecting…" : "Foo server"}</p>
                )}
              </div>
            </div>
            {list}
          </div>
          <Filter found={matched} />
        </>
      )}
      <div
        class="sizer"
        role="separator"
        tabIndex={0}
        aria-label="Width of the list"
        aria-orientation="vertical"
        aria-valuemin={WIDTH.min}
        aria-valuemax={WIDTH.max}
        aria-valuenow={width}
        onPointerDown={(event) => {
          event.stopPropagation();
          widen(event);
        }}
        onKeyDown={(event) => {
          const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
          if (step === undefined) return;
          event.preventDefault();
          streams.hold(true);
          clearTimeout(settled.current);
          settled.current = setTimeout(release, SETTLED_MS);
          resize(width + out * step);
        }}
      />
      {menu}
    </nav>
  );
}
