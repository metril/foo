// The shown session: its header and its terminal.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { PaneInfo } from "../gen/foo_pb.ts";
import { PaneStream } from "../pane.ts";
import type { Sessions } from "../sessions.ts";
import type { CreateView } from "../term/view.ts";
import { Icon, programIcon } from "./icons.tsx";
import { folder, sessionName } from "./names.ts";

export interface Terminals {
  createView: CreateView;
  /** Resolves when a view can measure its font. */
  loadFont(): Promise<void>;
}

interface Props {
  info: PaneInfo;
  host: { name: string; user: string } | undefined;
  sessions: Sessions;
  terminals: Terminals;
}

/** One for each pane shown: give it the pane's number as its key. */
export function PaneCard({ info, host, sessions, terminals }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [stream, setStream] = useState<PaneStream>();

  useLayoutEffect(() => {
    let made: PaneStream | undefined;
    let gone = false;
    void terminals.loadFont().then(() => {
      if (gone) return;
      const view = terminals.createView(ref.current!, {
        input: (bytes) => made?.input(bytes),
        resize: () => made?.fit(),
        focus: (focused, report) => made?.focused(focused, report),
      });
      made = new PaneStream(info.pane, view);
      sessions.open(made);
      setStream(made);
      view.focus();
    });
    return () => {
      gone = true;
      if (made) sessions.close(made);
    };
  }, []);

  const name = sessionName(info);
  return (
    <section class="pane" aria-label={name}>
      <header>
        <span class="chip">
          <Icon name="server" />
          {host?.name}
        </span>
        <Icon name={programIcon(info.name, info.title)} />
        <h2>{name}</h2>
        <span class="folder">{folder(info.cwd, host?.user ?? "")}</span>
      </header>
      <div class={`term ${stream?.state.value ?? ""}`}>
        <div ref={ref} />
      </div>
    </section>
  );
}
