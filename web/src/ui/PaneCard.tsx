// The shown session: its header and its terminal.
import { computed, useSignal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PaneInfo } from "../gen/foo_pb.ts";
import { programIcon } from "../model/programs.ts";
import { folder, sessionName } from "../model/status.ts";
import { PaneStream } from "../pane.ts";
import { SecretPrompt } from "../secret.ts";
import type { Sessions } from "../sessions.ts";
import type { CreateView } from "../term/view.ts";
import { Icon } from "./icons.tsx";
import { PasswordField } from "./PasswordField.tsx";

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
  const [shown, setShown] = useState<{ stream: PaneStream; prompt: SecretPrompt }>();
  // Counts what may have moved the cursor.
  const moves = useSignal(0);
  // Once unlisted, what was last listed, which no longer asks.
  const latest = useMemo(() => {
    let last = info;
    return computed(() => {
      const listed = sessions.list.value.find((p) => p.pane === info.pane);
      return listed ? (last = listed) : { ...last, asksSecret: false };
    });
  }, []);

  useLayoutEffect(() => {
    let made: PaneStream | undefined;
    let prompt: SecretPrompt | undefined;
    let gone = false;
    // As it was when this pane was chosen.
    const { keyboard } = sessions;
    // The terminal's focus-out was kept from the program, so its return is too.
    let unheard = false;
    void terminals.loadFont().then(() => {
      if (gone) return;
      const view = terminals.createView(ref.current!, {
        input: (bytes) => {
          prompt?.typed(bytes);
          made?.input(bytes);
        },
        resize: () => {
          made?.fit();
          moves.value++;
        },
        printed: () => {
          prompt?.printed();
          moves.value++;
        },
        moved: () => moves.value++,
        // Losing the keyboard to the password field is not leaving the pane.
        focus: (focused, report) => {
          if (!focused) unheard = !!prompt?.open.peek();
          made?.focused(focused, unheard ? undefined : report);
        },
      });
      made = new PaneStream(info.pane, view);
      sessions.open(made);
      if (keyboard) view.focus();
      prompt = new SecretPrompt(made, latest);
      setShown({ stream: made, prompt });
    });
    // Taken before the terminal sees it, as the window's shortcuts are.
    const key = (event: KeyboardEvent) => {
      if (event.code !== "KeyP" || !event.shiftKey || !event.altKey || event.ctrlKey || event.metaKey) return;
      if (document.querySelector("dialog, [role=menu]")) return;
      event.preventDefault();
      event.stopPropagation();
      prompt?.openByHand();
      // Already open, it only needs the keyboard.
      document.getElementById("secret-password")?.focus();
    };
    addEventListener("keydown", key, true);
    return () => {
      gone = true;
      removeEventListener("keydown", key, true);
      prompt?.dispose();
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
      <div class={`term ${shown?.stream.state.value ?? ""}`}>
        <div ref={ref} />
      </div>
      {shown && (
        <PasswordField prompt={shown.prompt} pane={shown.stream} who={`${host?.user ?? ""}@${host?.name ?? ""}`} moves={moves} anchor={ref} />
      )}
    </section>
  );
}
