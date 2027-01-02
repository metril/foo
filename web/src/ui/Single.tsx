// A window of its own: one pane or tab, its header with "Dock back", no list.
import { computed } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { bind, ui } from "../commands.ts";
import { install } from "../keys.ts";
import type { Link } from "../link/link.ts";
import { paneView } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { EndDialog } from "./EndDialog.tsx";
import type { Terminals } from "./PaneCard.tsx";
import { Panes } from "./Panes.tsx";
import { Keys, Outdated, PaneMenu } from "./Window.tsx";

export const GONE = "That pane has closed.";

export function Single({ link, workspace, terminals }: { link: Link; workspace: Workspace; terminals: Terminals }) {
  const { arrangement, model, seen } = workspace;
  const own = workspace.own!;
  bind(workspace);
  const focused = arrangement.focused.value;
  const state = own.state.value;
  const home = model.home.value;
  // Its name, with a dot while something in it needs you.
  const title = useMemo(
    () =>
      computed(() => {
        const views = arrangement.shown.value.length
          ? [...model.panes.value.values()].filter((p) => workspace.shows(p.pane)).map((p) => paneView(p, seen.at(p.pane), home))
          : [];
        const info = model.panes.value.get(arrangement.focused.value);
        const name = info && paneView(info, undefined, home).name;
        return (views.some((view) => view.state === "needs") ? "● " : "") + (name || "Foo");
      }),
    [home],
  ).value;

  useLayoutEffect(() => {
    document.title = title;
  }, [title]);

  useLayoutEffect(() => {
    const stop = install(workspace);
    return () => {
      stop();
      document.title = "Foo";
    };
  }, []);

  // One that had its pane goes with it; one that never did says why it is empty.
  const had = useRef(false);
  had.current ||= arrangement.shown.value.length > 0;
  useLayoutEffect(() => {
    if (state === "gone" && had.current) window.close();
  }, [state]);

  // One that takes its pane over from another window takes the keyboard too.
  const waited = useRef(false);
  useLayoutEffect(() => {
    if (state === "elsewhere" || state === "waiting") waited.current = true;
    else if (state === "open" && waited.current) arrangement.focus(arrangement.focused.peek());
  }, [state]);

  // The one thing there is to press.
  const take = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => take.current?.focus(), [state]);

  useLayoutEffect(() => {
    if (ui.said.peek()?.pane !== focused) ui.said.value = undefined;
  }, [focused]);

  const lost = link.state.value !== "online" || !link.serverUp.value;
  if (state === "waiting") {
    return (
      <div class="status">
        <p role="status">It is open in another window.</p>
        <button ref={take} onClick={() => own.take()}>Show it here</button>
      </div>
    );
  }
  if (state !== "open") {
    return (
      <p class="status" role="status">
        {state === "gone" ? GONE : "It is open in another window."}
      </p>
    );
  }
  return (
    <div class="window single">
      <main>
        <Outdated link={link} />
        {!arrangement.shown.value.length && <p class="status" role="status">{lost ? "Reconnecting…" : own.away.value.size ? "Its panes are in other windows." : "Connecting…"}</p>}
        <Panes workspace={workspace} host={link.host.value} terminals={terminals} note={lost ? "Reconnecting…" : link.error.value} />
      </main>
      <PaneMenu />
      <EndDialog workspace={workspace} />
      {ui.dialog.value?.kind === "keys" && <Keys workspace={workspace} />}
    </div>
  );
}
