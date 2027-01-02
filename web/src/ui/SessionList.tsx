// The host's block and a row for each of its sessions.
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Session } from "../gen/foo_pb.ts";
import type { Link } from "../link/link.ts";
import { panesOf, sessionView, steady } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { useMenu } from "./Menu.tsx";

interface EndProps {
  name: string;
  several: boolean;
  /** Returns what takes the focus, the row that had it being about to go. */
  end(): HTMLElement | undefined;
  cancel(): void;
}

function EndDialog({ name, several, end, cancel }: EndProps) {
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
      <p id="end-question">End {name}? The {several ? "programs" : "program"} in it will be closed.</p>
      <div class="actions">
        <button class="primary" onClick={() => (next.current = end())}>End</button>
        <button onClick={cancel} autofocus>Cancel</button>
      </div>
    </dialog>
  );
}

export function SessionList({ link, workspace }: { link: Link; workspace: Workspace }) {
  const { arrangement, model } = workspace;
  const { opener, menu } = useMenu();
  const [ending, setEnding] = useState<{ session: Session; name: string }>();
  const host = link.host.value;
  const lost = link.state.value !== "online";
  const current = arrangement.current()?.session;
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
        <button class="icon" aria-label="New session" title="New session (⇧⌥N)" disabled={lost} onClick={() => void workspace.create()}>
          <Icon name="plus" />
        </button>
      </div>
      <ul>
        {model.sessions.value.map((session) => (
          <Row
            key={session.session}
            session={session}
            current={session.session === current}
            workspace={workspace}
            user={host?.user ?? ""}
            opener={opener}
            end={(name) => setEnding({ session, name })}
          />
        ))}
      </ul>
      {menu}
      {ending && (
        <EndDialog
          name={ending.name}
          several={ending.session.tabs.flatMap((tab) => panesOf(tab.root)).length > 1}
          end={() => {
            const rows = [...document.querySelectorAll<HTMLElement>(".row")];
            const at = rows.findIndex((row) => row.dataset.session === String(ending.session.session));
            void workspace.end(ending.session.session);
            setEnding(undefined);
            return rows[at + 1] ?? rows[at - 1];
          }}
          cancel={() => setEnding(undefined)}
        />
      )}
    </nav>
  );
}

function Row({ session, current, workspace, user, opener, end }: {
  session: Session;
  current: boolean;
  workspace: Workspace;
  user: string;
  opener: ReturnType<typeof useMenu>["opener"];
  end(name: string): void;
}) {
  const { arrangement, model, seen } = workspace;
  const focused = arrangement.focused.value;
  const view = useMemo(
    () => steady(() => sessionView(session, (id) => model.pane(id).value, (id) => seen.at(id), user, focused)),
    [session, user, focused],
  ).value;
  if (!view) return null;
  const waiting = view.state === "needs";
  return (
    <li>
      <button
        class={waiting ? "row waiting" : "row"}
        data-session={session.session}
        aria-current={current ? "true" : undefined}
        onClick={() => arrangement.show({ session: session.session })}
        {...opener(() => [{ label: "End session", run: () => end(view.name) }])}
      >
        <Icon name={view.icon} />
        <span class="name">{view.name}</span>
        <span class="folder">{view.folder}</span>
        {waiting && <span class="state">needs you</span>}
      </button>
    </li>
  );
}
