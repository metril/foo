// One pane: its header and its terminal. It stays mounted while the pane is off
// screen and recent, hidden and detached.
import { create } from "@bufbuild/protobuf";
import { computed, useSignal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { PaneInfoSchema } from "../gen/foo_pb.ts";
import { paneView } from "../model/status.ts";
import type { Rect } from "../model/tree.ts";
import { PaneStream } from "../pane.ts";
import { SecretPrompt } from "../secret.ts";
import type { CreateView, TerminalView } from "../term/view.ts";
import type { Workspace } from "../workspace.ts";
import { Icon } from "./icons.tsx";
import { PasswordField } from "./PasswordField.tsx";

export interface Terminals {
  createView: CreateView;
  /** Resolves when a view can measure its font. */
  loadFont(): Promise<void>;
}

interface Props {
  pane: number;
  /** Its place on screen; none while it is hidden. */
  rect: Rect | undefined;
  workspace: Workspace;
  host: { name: string; user: string } | undefined;
  terminals: Terminals;
}

const percent = (part: number) => `${part * 100}%`;

/** One for each pane that has a terminal: give it the pane's number as its key. */
export function PaneCard({ pane, rect, workspace, host, terminals }: Props) {
  const { arrangement, model, streams } = workspace;
  const ref = useRef<HTMLDivElement>(null);
  const [made, setMade] = useState<{ stream: PaneStream; view: TerminalView }>();
  const [prompt, setPrompt] = useState<SecretPrompt>();
  /** What the terminal's events are for. */
  const live = useRef<{ stream?: PaneStream; prompt?: SecretPrompt; giving?: boolean }>({}).current;
  // Counts what may have moved the cursor.
  const moves = useSignal(0);
  // Once unlisted, what was last listed, which no longer asks.
  const latest = useMemo(() => {
    let last = create(PaneInfoSchema, { pane });
    const info = model.pane(pane);
    return computed(() => {
      const listed = info.value;
      return listed ? (last = listed) : { ...last, asksSecret: false };
    });
  }, []);
  const visible = rect !== undefined;
  const focused = arrangement.focused.value === pane;
  const turn = arrangement.turn.value;

  useLayoutEffect(() => {
    let view: TerminalView | undefined;
    let gone = false;
    // The terminal's focus-out was kept from the program, so its return is too.
    let unheard = false;
    void terminals.loadFont().then(() => {
      if (gone) return;
      view = terminals.createView(ref.current!, {
        input: (bytes) => {
          live.prompt?.typed(bytes);
          live.stream?.input(bytes);
        },
        resize: () => {
          live.stream?.fit();
          moves.value++;
        },
        printed: () => {
          live.prompt?.printed();
          moves.value++;
        },
        moved: () => moves.value++,
        // Losing the keyboard to the password field is not leaving the pane.
        focus: (focused, report) => {
          if (!focused) unheard = !!live.prompt?.open.peek();
          // The person's focus, not the page's own.
          else if (!live.giving) workspace.use();
          live.stream?.focused(focused, unheard ? undefined : report);
        },
      });
      const stream = (live.stream = new PaneStream(pane, view));
      stream.typedInto = () => stream.hasKeyboard() || !!live.prompt?.field.focused();
      streams.open(stream);
      setMade({ stream, view });
    });
    return () => {
      gone = true;
      if (live.stream) streams.close(live.stream);
    };
  }, []);

  // Before it is placed, and so measured.
  useLayoutEffect(() => made?.view.onScreen?.(visible), [made, visible]);

  useLayoutEffect(() => {
    if (made && visible) streams.place(pane);
    else streams.unplace(pane);
  }, [made, visible]);

  useLayoutEffect(() => made?.view.ground?.(focused), [made, focused]);

  // Before the field is made, which takes the keyboard from its terminal only.
  useLayoutEffect(() => {
    if (!made || !visible || !focused || !arrangement.take(pane)) return;
    live.giving = true;
    made.view.focus();
    live.giving = false;
  }, [made, visible, focused, turn]);

  // The field is there only while the pane is on screen: nothing typed into it
  // waits out of sight.
  useLayoutEffect(() => {
    if (!made || !visible) return;
    const { stream } = made;
    const prompt = new SecretPrompt(stream, latest);
    // A field with the keyboard or with text in it keeps the pane where it is.
    stream.keeps = () => stream.holding || (!!prompt.open.peek() && (prompt.field.focused() || prompt.field.filled()));
    live.prompt = prompt;
    setPrompt(prompt);
    return () => {
      prompt.dispose();
      stream.keeps = () => stream.holding;
      live.prompt = undefined;
      setPrompt(undefined);
    };
  }, [made, visible]);

  // ⇧⌥P is the focused pane's, taken before its terminal sees it.
  useLayoutEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.code !== "KeyP" || !event.shiftKey || !event.altKey || event.ctrlKey || event.metaKey) return;
      if (arrangement.focused.peek() !== pane || document.querySelector("dialog, [role=menu]")) return;
      event.preventDefault();
      event.stopPropagation();
      live.prompt?.openByHand();
      // Already open, it only needs the keyboard.
      ref.current!.closest("section")!.querySelector<HTMLElement>("input[type=password]")?.focus();
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  }, []);

  // Nothing of its state is shown here, so what was seen makes no difference.
  const view = paneView(latest.value, undefined, host?.user ?? "");
  const place = rect && { left: percent(rect.x), top: percent(rect.y), width: percent(rect.w), height: percent(rect.h) };
  return (
    <div class="slot" hidden={!visible} style={place}>
      <section class={focused ? "pane focused" : "pane"} aria-label={view.name} data-pane={pane} onFocusIn={() => arrangement.focus(pane, false)}>
        <header
          onPointerDown={(event) => {
            event.preventDefault();
            arrangement.focus(pane);
          }}
        >
          <span class="chip">
            <Icon name="server" />
            {host?.name}
          </span>
          <Icon name={view.icon} />
          <h2>{view.name}</h2>
          <span class="folder">{view.folder}</span>
        </header>
        <div class={`term ${made?.stream.state.value ?? ""}`}>
          <div ref={ref} />
        </div>
        {made && prompt && (
          <PasswordField prompt={prompt} pane={made.stream} who={`${host?.user ?? ""}@${host?.name ?? ""}`} moves={moves} anchor={ref} />
        )}
      </section>
    </div>
  );
}
