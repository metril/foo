// The host's block and a row for each of its sessions.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { PaneInfo } from "../gen/foo_pb.ts";
import type { Link } from "../link/link.ts";
import { programIcon } from "../model/programs.ts";
import { folder, sessionName } from "../model/status.ts";
import type { Sessions } from "../sessions.ts";
import { Icon } from "./icons.tsx";
import { useMenu } from "./Menu.tsx";

interface EndProps {
  name: string;
  /** Returns what takes the focus, the row that had it being about to go. */
  end(): HTMLElement | undefined;
  cancel(): void;
}

function EndDialog({ name, end, cancel }: EndProps) {
  const next = useRef<HTMLElement | undefined>(undefined);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      // While it is still modal, nothing outside it can take the focus.
      dialog.close();
      (next.current ?? from)?.focus();
    };
  }, []);
  return (
    <dialog class="card" ref={ref} onClose={cancel} aria-labelledby="end-question">
      <p id="end-question">End {name}? The program in it will be closed.</p>
      <div class="actions">
        <button class="primary" onClick={() => (next.current = end())}>End</button>
        <button onClick={cancel} autofocus>Cancel</button>
      </div>
    </dialog>
  );
}

export function SessionList({ link, sessions }: { link: Link; sessions: Sessions }) {
  const { opener, menu } = useMenu();
  const [ending, setEnding] = useState<PaneInfo>();
  const host = link.host.value;
  const lost = link.state.value !== "online";
  return (
    <nav class={lost || !link.serverUp.value ? "sidebar lost" : "sidebar"} aria-label="Sessions">
      <div class="host" {...opener(() => [{ label: "Log out", run: () => link.logout() }])}>
        <span class="tile">
          <Icon name="server" />
        </span>
        <div>
          <h1>{host?.name}</h1>
          {!lost && link.error.value ? (
            <p class="error" role="alert" title={link.error.value}>{link.error.value}</p>
          ) : (
            <p>{lost ? "Reconnecting…" : "Foo server"}</p>
          )}
        </div>
        <button class="icon" aria-label="New session" title="New session (⇧⌥N)" disabled={lost} onClick={() => void sessions.create()}>
          <Icon name="plus" />
        </button>
      </div>
      <ul>
        {sessions.list.value.map((pane) => (
          <li key={pane.pane}>
            <button
              class={pane.asksSecret ? "row waiting" : "row"}
              aria-current={pane.pane === sessions.shown.value ? "true" : undefined}
              onClick={() => sessions.show(pane.pane)}
              {...opener(() => [{ label: "End session", run: () => setEnding(pane) }])}
            >
              <Icon name={programIcon(pane.name, pane.title)} />
              <span class="name">{sessionName(pane)}</span>
              <span class="folder">{folder(pane.cwd, host?.user ?? "")}</span>
              {pane.asksSecret && <span class="state">needs you</span>}
            </button>
          </li>
        ))}
      </ul>
      {menu}
      {ending && (
        <EndDialog
          name={sessionName(ending)}
          end={() => {
            const rows = [...document.querySelectorAll<HTMLElement>(".row")];
            const at = sessions.list.value.findIndex((p) => p.pane === ending.pane);
            void sessions.end(ending.pane);
            setEnding(undefined);
            return rows[at + 1] ?? rows[at - 1];
          }}
          cancel={() => setEnding(undefined)}
        />
      )}
    </nav>
  );
}
