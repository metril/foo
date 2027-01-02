// The page once logged in: the sessions, and the shown ones' panes.
import { useLayoutEffect, useMemo } from "preact/hooks";
import type { Link } from "../link/link.ts";
import { sessionView, steady } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import type { Terminals } from "./PaneCard.tsx";
import { Panes } from "./Panes.tsx";
import { SessionList } from "./SessionList.tsx";

export function Window({ link, workspace, terminals }: { link: Link; workspace: Workspace; terminals: Terminals }) {
  const { arrangement, model, seen } = workspace;
  const focused = arrangement.focused.value;
  const active = arrangement.current();
  const session = model.sessions.value.find((s) => s.session === active?.session);
  const host = link.host.value;
  const view = useMemo(
    () => steady(() => session && sessionView(session, (id) => model.pane(id).value, (id) => seen.at(id), host?.user ?? "", focused)),
    [session, host, focused],
  ).value;
  const title = view && host ? `${view.name} · ${host.name}` : "Foo";

  useLayoutEffect(() => {
    document.title = title;
  }, [title]);

  useLayoutEffect(() => {
    const find = (selector: string) => document.querySelector<HTMLElement>(selector);
    // Taken before the terminal sees them.
    const key = (event: KeyboardEvent) => {
      if (!(event.shiftKey && event.altKey) || event.ctrlKey || event.metaKey) return;
      // Held down, a shortcut counts once, and still stays from the terminal.
      if (event.repeat) {
        event.preventDefault();
        return event.stopPropagation();
      }
      if (event.code === "KeyN") void workspace.create();
      // The way out of the terminal, which keeps Tab for itself.
      else if (event.code === "KeyS") (find(".row[aria-current]") ?? find(".host button"))?.focus();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    addEventListener("keydown", key, true);
    return () => {
      removeEventListener("keydown", key, true);
      document.title = "Foo";
    };
  }, []);

  return (
    <div class="window">
      <SessionList link={link} workspace={workspace} />
      <main>
        {link.outdated.value && (
          <p class="card error" role="alert">
            This page and the Foo server on the host are too far apart in version. Restart the server with{" "}
            <code>foo server stop</code> and <code>foo server start</code>. The programs in your sessions keep running.
          </p>
        )}
        <Panes workspace={workspace} host={host} terminals={terminals} />
      </main>
    </div>
  );
}
