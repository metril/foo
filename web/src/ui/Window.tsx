// The page once logged in: the sessions, and the shown one's pane.
import { useLayoutEffect } from "preact/hooks";
import type { Link } from "../link/link.ts";
import { sessionName } from "../model/status.ts";
import type { Sessions } from "../sessions.ts";
import { PaneCard, type Terminals } from "./PaneCard.tsx";
import { SessionList } from "./SessionList.tsx";

export function Window({ link, sessions, terminals }: { link: Link; sessions: Sessions; terminals: Terminals }) {
  const shown = sessions.shown.value;
  const gone = sessions.gone.value;
  const info = sessions.list.value.find((p) => p.pane === shown) ?? (gone?.pane === shown ? gone : undefined);
  const host = link.host.value;
  const title = info && host ? `${sessionName(info)} · ${host.name}` : "Foo";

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
      if (event.code === "KeyN") void sessions.create();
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
      <SessionList link={link} sessions={sessions} />
      <main>
        {link.outdated.value && (
          <p class="card error" role="alert">
            This page and the Foo server on the host are too far apart in version. Restart the server with{" "}
            <code>foo server stop</code> and <code>foo server start</code>. The programs in your sessions keep running.
          </p>
        )}
        {info && <PaneCard key={info.pane} info={info} host={host} sessions={sessions} terminals={terminals} />}
      </main>
    </div>
  );
}
