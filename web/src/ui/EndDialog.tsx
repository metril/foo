// The question before a session with something running in it is ended.
import { useLayoutEffect, useRef } from "preact/hooks";
import { giveBack, ui } from "../commands.ts";
import type { Workspace } from "../workspace.ts";

export function EndDialog({ workspace }: { workspace: Workspace }) {
  const dialog = ui.dialog.value;
  return dialog?.kind === "end" ? <Question workspace={workspace} {...dialog} /> : null;
}

function Question({ workspace, session, name, several, why }: {
  workspace: Workspace;
  session: number;
  name: string;
  several: boolean;
  /** What is busy in it; empty if nothing says. */
  why: string;
}) {
  const next = useRef<HTMLElement | undefined>(undefined);
  const from = useRef<Element | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  const close = () => void (ui.dialog.value = undefined);
  useLayoutEffect(() => {
    const had = (from.current = document.activeElement) as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      // While it is still modal, nothing outside it can take the focus.
      dialog.close();
      giveBack(next.current ?? had);
    };
  }, []);
  // From the list, the keyboard goes on to a neighbour of the row that goes.
  const end = () => {
    const rows = [...document.querySelectorAll<HTMLElement>(".row[data-session]")];
    const at = rows.findIndex((row) => row.dataset.session === String(session));
    const listed = !!document.querySelector(".sidebar")?.contains(from.current);
    next.current = listed ? (rows[at + 1] ?? rows[at - 1]) : undefined;
    void workspace.end(session);
    close();
  };
  return (
    <dialog class="card" ref={ref} onClose={() => ref.current && close()} aria-labelledby="end-question">
      <p id="end-question">
        {`End ${name}? ${why || `The ${several ? "programs" : "program"} in it will be closed.`}`}
      </p>
      <div class="actions">
        <button class="primary" onClick={end}>End</button>
        <button onClick={close} autofocus>Cancel</button>
      </div>
    </dialog>
  );
}
