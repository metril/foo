// The list along the top or bottom: the host, as many of its sessions as fit on
// one line, and for the rest their number and what they need.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { commands, shown, ui } from "../commands.ts";
import type { Link } from "../link/link.ts";
import { prefs } from "../list.ts";
import type { State } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Eye, Find } from "./Activity.tsx";
import { Icon } from "./icons.tsx";
import { Row, useRepeats, useStates, useTree, useViews } from "./rows.tsx";

/** The height of a line of sessions, as in the style sheet. */
const LINE = 30;
const COUNTED: [State, string, string][] = [["needs", "needs you", "need you"], ["working", "working", "working"], ["done", "done", "done"]];

export function SessionBar({ link, workspace, over, needs }: { link: Link; workspace: Workspace; over: boolean; needs: number }) {
  const { model } = workspace;
  const host = link.host.value;
  const lost = link.state.value !== "online";
  const { side } = prefs.value;
  const { nav, handlers, menu, at, current, back } = useTree(workspace, link, { bar: true, over });
  const views = useViews(workspace);
  const sessions = model.sessions.value;
  const focused = workspace.arrangement.focused.value;
  const each = sessions.map((s) => views.session(s, s.session === current ? focused : undefined));
  const states = useStates(each, [sessions, model.home.value, focused]);
  const same = useRepeats([sessions.map((s, i) => [`s${s.session}`, each[i]!] as const)]);
  const renaming = ui.renaming.value;
  const drag = ui.drag.value;
  const strip = useRef<HTMLDivElement>(null);
  /** What a wheel has turned towards the next line. */
  const turned = useRef(0);
  /** The places of those on another line. */
  const [away, setAway] = useState("");

  const measure = () => {
    const line = strip.current!;
    const rows = [...line.querySelectorAll<HTMLElement>(".row")];
    setAway(rows.flatMap((row, i) => (Math.abs(row.offsetTop - line.scrollTop) < LINE / 2 ? [] : [i])).join());
  };
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    // A name that grows, or a narrower window, moves what is on the line.
    const names = new MutationObserver(measure);
    names.observe(strip.current!, { subtree: true, childList: true, characterData: true });
    // A frame later: what it counts takes room from the line, which within the
    // observer's own turn the browser reports as a loop.
    let frame = 0;
    const size =
      globalThis.ResizeObserver &&
      new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(measure);
      });
    size?.observe(strip.current!);
    return () => {
      cancelAnimationFrame(frame);
      names.disconnect();
      size?.disconnect();
    };
  }, []);

  const hidden = away ? away.split(",").map(Number) : [];
  const keys = sessions.map((s) => `s${s.session}`);
  const stop = at ?? (keys.includes(`s${current}`) ? `s${current}` : "host");

  return (
    <nav ref={nav} class={`sidebar bar ${side}${over ? " over" : ""}${lost || !link.serverUp.value ? " lost" : ""}`} aria-label="Sessions" tabIndex={-1} {...handlers}>
      <div class="group" role="tree" aria-label="Sessions" aria-orientation="horizontal">
        <div class="host" role="treeitem" data-key="host" aria-level={1} aria-haspopup="menu" tabIndex={stop === "host" ? 0 : -1} title={!lost && link.error.value ? link.error.value : host?.name}>
          <span class="tile">
            <Icon name="server" />
          </span>
          <h1 dir="auto">{host?.name}</h1>
        </div>
        <div
          class="strip"
          role="none"
          ref={strip}
          onScroll={measure}
          // A trackpad turns by a little at a time; a wheel that counts lines, by one.
          onWheel={(event) => {
            turned.current += (event.deltaY || event.deltaX) * (event.deltaMode ? LINE : 1);
            if (Math.abs(turned.current) < LINE) return;
            strip.current!.scrollTop += Math.sign(turned.current) * LINE;
            turned.current = 0;
          }}
        >
          {sessions.map((session, i) => {
            const id = session.session;
            const key = `s${id}`;
            return (
              <Row
                key={key}
                workspace={workspace}
                of={key}
                kind="session"
                id={id}
                view={each[i]!}
                level={2}
                bar
                same={same.has(key)}
                stop={stop === key}
                current={id === current}
                line={drag?.line?.key === key ? (drag.line.after ? "after" : "before") : undefined}
                drop={!!drag?.over && "session" in drag.over && drag.over.session === id}
                renaming={!!renaming && "session" in renaming && renaming.session === id}
                back={back}
              />
            );
          })}
        </div>
      </div>
      {lost ? (
        <p class="said">Reconnecting…</p>
      ) : (
        link.error.value && <p class="said error" role="alert" title={link.error.value}>{link.error.value}</p>
      )}
      {COUNTED.map(([state, one, more]) => {
        const count = hidden.filter((i) => states[i] === state).length;
        const label = `${count} ${count === 1 ? one : more}`;
        return count ? <span key={state} class={`count ${state}`} role="img" aria-label={label} title={label}>{count}</span> : null;
      })}
      {hidden.length > 0 && (
        <button
          class="more"
          aria-label={`${hidden.length} more, ${commands.pickSession.label.toLowerCase()}`}
          title={`${commands.pickSession.label} (${shown("pickSession")})`}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => commands.pickSession.run()}
        >{`+${hidden.length}`}</button>
      )}
      <span class="fill" />
      <Eye needs={needs} />
      <Find />
      <button class="icon" aria-label="New session" title={`New session (${shown("newSession")})`} disabled={lost} onClick={() => void workspace.create()}>
        <Icon name="plus" />
      </button>
      {menu}
    </nav>
  );
}
