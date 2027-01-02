// The host's block and a row for each of its sessions.
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { commands, type CommandId, endSession, shown, ui } from "../commands.ts";
import type { Session } from "../gen/foo_pb.ts";
import type { Link } from "../link/link.ts";
import { sessionView, steady } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { useMenu } from "./Menu.tsx";
import { Rename } from "./Rename.tsx";

interface EndProps {
  /** Given what had the focus when it opened. */
  from: { current: Element | null };
  name: string;
  several: boolean;
  /** The programs that are busy; empty if nothing says. */
  running: string;
  /** Returns what takes the focus, if what had it is about to go. */
  end(): HTMLElement | undefined;
  cancel(): void;
}

function EndDialog({ name, several, running, end, cancel, from: had }: EndProps) {
  const next = useRef<HTMLElement | undefined>(undefined);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const from = (had.current = document.activeElement) as HTMLElement | null;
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
      <p id="end-question">
        {`End ${name}? ${running ? `Still running: ${running}.` : `The ${several ? "programs" : "program"} in it will be closed.`}`}
      </p>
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
  const dialog = ui.dialog.value;
  const ending = dialog?.kind === "end" ? dialog : undefined;
  const done = () => void (ui.dialog.value = undefined);
  const item = (id: CommandId) => ({ label: commands[id].label, hint: shown(id), run: () => commands[id].run() });
  const from = useRef<Element | null>(null);
  const host = link.host.value;
  const lost = link.state.value !== "online";
  const current = arrangement.current()?.session;
  return (
    <nav class={lost || !link.serverUp.value ? "sidebar lost" : "sidebar"} aria-label="Sessions">
      <div class="host" {...opener(() => [{ label: "Log out", run: () => link.logout() }, item("newSession"), item("keys")])}>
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
        <button class="icon" aria-label="New session" title={`New session (${shown("newSession")})`} disabled={lost} onClick={() => void workspace.create()}>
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
            end={() => endSession(session.session)}
          />
        ))}
      </ul>
      {menu}
      {ending && (
        <EndDialog
          name={ending.name}
          several={ending.several}
          running={ending.running}
          end={() => {
            const rows = [...document.querySelectorAll<HTMLElement>(".row")];
            const at = rows.findIndex((row) => row.dataset.session === String(ending.session));
            const listed = !!document.querySelector(".sidebar")?.contains(from.current);
            void workspace.end(ending.session);
            done();
            return listed ? (rows[at + 1] ?? rows[at - 1]) : undefined;
          }}
          from={from}
          cancel={done}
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
  end(): void;
}) {
  const { arrangement, model, seen } = workspace;
  const focused = arrangement.focused.value;
  const view = useMemo(
    () => steady(() => sessionView(session, (id) => model.pane(id).value, (id) => seen.at(id), user, focused)),
    [session, user, focused],
  ).value;
  const renaming = ui.renaming.value;
  const over = ui.drag.value?.over;
  if (!view) return null;
  const waiting = view.state === "needs";
  if (renaming && "session" in renaming && renaming.session === session.session) {
    return (
      <li>
        <Rename
          label="Session name"
          value={view.name}
          done={(name, byKey) => {
            ui.renaming.value = undefined;
            if (name !== undefined) void workspace.rename({ case: "session", value: session.session }, name);
            if (byKey) arrangement.focus(arrangement.focused.peek());
          }}
        />
      </li>
    );
  }
  return (
    <li>
      <button
        class={`${waiting ? "row waiting" : "row"}${over && "session" in over && over.session === session.session ? " drop" : ""}`}
        data-session={session.session}
        aria-current={current ? "true" : undefined}
        onClick={() => arrangement.show({ session: session.session })}
        {...opener(() => [{ label: "End session", run: end }])}
      >
        <Icon name={view.icon} />
        <span class="name">{view.name}</span>
        <span class="folder">{view.folder}</span>
        {waiting && <span class="state">needs you</span>}
      </button>
    </li>
  );
}
