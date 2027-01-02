// One pane: its header and its terminal. It stays mounted while the pane is off
// screen and recent, hidden and detached.
import { create } from "@bufbuild/protobuf";
import { computed, useSignal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { PaneInfoSchema } from "../gen/foo_pb.ts";
import { paneView } from "../model/status.ts";
import type { Rect } from "../model/tree.ts";
import { commands, type CommandId, shown, ui, PREFIX } from "../commands.ts";
import { dragHeader } from "./drag.ts";
import { PaneStream } from "../pane.ts";
import { SecretPrompt } from "../secret.ts";
import type { CopyMode } from "../term/copy.ts";
import type { CreateView, TerminalView } from "../term/view.ts";
import type { Workspace } from "../workspace.ts";
import { Icon, type IconName } from "./icons.tsx";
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
  /** Said here while this pane has the focus and nothing else is to be said. */
  note?: string;
}

/** A Return this soon after another key may be the end of what was being typed. */
const ENTER_MS = 1_000;
/** When a key but Return last went down in any pane, on the events' clock. */
let typedAt = -Infinity;

const percent = (part: number) => `${part * 100}%`;

/** The words to look for, in the header while they are typed. */
function Search({ copy, view, down, missed }: { copy: CopyMode; view: TerminalView; down: boolean; missed: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => ref.current!.focus(), []);
  const close = () => {
    copy.halt();
    copy.search.value = undefined;
    view.focus();
  };
  return (
    <label class="copy-search">
      <span aria-hidden="true">{down ? "/" : "?"}</span>
      <input
        ref={ref}
        class="copy-search"
        aria-label={down ? "Search down" : "Search up"}
        data-missed={missed || undefined}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        onInput={() => {
          copy.halt();
          if (missed) copy.search.value = { down, missed: false };
        }}
        onKeyDown={(event) => {
          // Safari says of the key that ends a composition only that it was 229.
          if (event.isComposing || event.keyCode === 229 || (event.key !== "Enter" && event.key !== "Escape")) return;
          event.preventDefault();
          const words = event.currentTarget.value;
          if (event.key === "Escape" || !words) return close();
          const answer = (found: boolean) => (found ? close() : void (copy.search.value = { down, missed: true }));
          const found = copy.find(words, down);
          if (typeof found === "boolean") answer(found);
          else void found.then(answer);
        }}
        onBlur={(event) => {
          const input = event.currentTarget;
          queueMicrotask(() => input.isConnected && document.activeElement !== input && (copy.search.value = undefined));
        }}
      />
    </label>
  );
}

/** One for each pane that has a terminal: give it the pane's number as its key. */
export function PaneCard({ pane, rect, workspace, host, terminals, note }: Props) {
  const { arrangement, model, streams } = workspace;
  const ref = useRef<HTMLDivElement>(null);
  const [made, setMade] = useState<{ stream: PaneStream; view: TerminalView }>();
  const [prompt, setPrompt] = useState<SecretPrompt>();
  /** What the terminal's events are for. */
  const live = useRef<{ view?: TerminalView; stream?: PaneStream; prompt?: SecretPrompt; giving?: boolean }>({}).current;
  /** To this pane's own program. */
  const own = (bytes: Uint8Array, report = false) => {
    live.prompt?.typed(bytes);
    live.stream?.input(bytes, report);
  };
  /** Typed, pasted, or sent by a command: held while the keyboard is on its way to another pane. */
  const input = (bytes: Uint8Array) => void (workspace.holds(pane, bytes) || own(bytes));
  /** The card has the keyboard because a pane went by itself, and says so. */
  const aside = useSignal(false);
  /** That reason holds until the keyboard is in a terminal again, here or in another pane. */
  const wentBy = useRef(false);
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
      view = live.view = terminals.createView(ref.current!, {
        input,
        report: (bytes) => own(bytes, true),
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
          if (!focused) unheard = !!(live.prompt?.open.peek() || view!.copy?.search.peek());
          // The person's focus, not the page's own.
          else if (!live.giving) workspace.use();
          live.stream?.focused(focused, unheard ? undefined : report);
        },
      });
      const stream = (live.stream = new PaneStream(pane, view));
      // A password is asked for: the keyboard goes back to where it was typed.
      stream.prompted = () => view?.copy?.leave();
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

  // Where the keyboard is put without the person's doing.
  useLayoutEffect(() => {
    if (!visible || !focused || !arrangement.takeCard(pane)) return;
    const card = ref.current!.closest<HTMLElement>(".pane")!;
    wentBy.current = true;
    card.focus();
    aside.value = document.activeElement === card;
  }, [visible, focused, turn]);

  useLayoutEffect(() => {
    if (!focused) wentBy.current = false;
  }, [focused]);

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

  // What the commands ask of the pane.
  useLayoutEffect(() => {
    const card = {
      password: () => {
        live.prompt?.openByHand();
        // Already open, it only needs the keyboard.
        ref.current!.closest("section")!.querySelector<HTMLElement>("input[type=password]")?.focus();
      },
      send: (bytes: Uint8Array) => void (live.view?.copy?.on || input(bytes)),
      // A paste asked for by name ends the reading back.
      paste: (text: string) => {
        live.view?.copy?.leave();
        live.stream?.paste(text);
      },
      copy: () => live.view?.copy,
    };
    ui.panes.set(pane, card);
    return () => void (ui.panes.get(pane) === card && ui.panes.delete(pane));
  }, []);

  // Nothing of its state is shown here, so what was seen makes no difference.
  const view = paneView(latest.value, undefined, workspace.model.home.value);
  const place = rect && { left: percent(rect.x), top: percent(rect.y), width: percent(rect.w), height: percent(rect.h) };
  const over = ui.drag.value?.over;
  const said = ui.said.value;
  const moving = ui.moving.value?.pane === pane;
  const copy = made?.view.copy;
  const at = copy?.place.value;
  const search = copy?.search.value;
  const mode = moving
    ? "Move: arrows, Return keeps, Esc cancels"
    : focused && ui.prefix.value
      ? PREFIX
      : said?.pane === pane
        ? said.text
        : aside.value
          ? "Return to type here"
          : focused
          ? (note ?? "")
          : "";
  // Not the commands' own `enabled`, which would draw every card for any pane's change.
  const arranges = workspace.online.value && model.layouts.value;
  const button = (id: CommandId, icon: IconName, extra = "") =>
    arranges && (
      <button
        class={`icon ${extra}`}
        aria-label={commands[id].label}
        title={`${commands[id].label} (${shown(id)})`}
        onClick={() => commands[id].run(pane)}
      >
        <Icon name={icon} />
      </button>
    );
  return (
    <div class="slot" hidden={!visible} style={place}>
      <section
        class={focused ? "pane focused" : "pane"}
        aria-label={view.name}
        data-pane={pane}
        // For the keyboard when it must not be in the terminal.
        tabIndex={-1}
        data-drop={over && "pane" in over && over.pane === pane ? over.edge : undefined}
        onFocusIn={(event) => {
          // Back on the card, as from a dialog, it says so again.
          if (event.target !== event.currentTarget) aside.value = wentBy.current = false;
          else aside.value = wentBy.current;
          arrangement.focus(pane, false);
        }}
        // Not as the whole window is left.
        onFocusOut={(event) => {
          if (event.relatedTarget || document.hasFocus()) aside.value = false;
        }}
        onKeyDownCapture={(event) => {
          if (event.key !== "Enter" && !["Shift", "Control", "Alt", "Meta"].includes(event.key)) typedAt = event.timeStamp;
        }}
        // Return on the card enters the terminal, and is not typed there.
        onKeyDown={(event) => {
          const { key, repeat, target, currentTarget, timeStamp } = event;
          if (target !== currentTarget || key !== "Enter" || repeat || event.ctrlKey || event.altKey || event.metaKey) return;
          event.preventDefault();
          if (timeStamp - typedAt >= ENTER_MS) arrangement.focus(pane);
        }}
      >
        <header
          onPointerDown={(event) => {
            if ((event.target as Element).matches("input")) return;
            event.preventDefault();
            if ((event.target as Element).closest("button")) return;
            arrangement.focus(pane);
            if (event.button === 0) dragHeader(workspace, pane, event);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            arrangement.focus(pane);
            ui.menu.value = { pane, x: event.clientX, y: event.clientY };
          }}
        >
          <span class="chip">
            <Icon name="server" />
            {host?.name}
          </span>
          <Icon name={view.icon} />
          <h2>{view.name}</h2>
          <span class="folder">{view.folder}</span>
          <span class="fill" />
          <span class="mode" role="status" title={mode || undefined}>{mode}</span>
          {copy && search ? <Search copy={copy} view={made!.view} down={search.down} missed={search.missed} /> : at && !mode && <span class="mode">
              <span class="word">copy </span>
              {at.at}/{at.of}
            </span>}
          {copy && <span class="spoken" aria-live="polite">{copy.said.value}</span>}
          {arrangement.zoomed.value === pane && (
            <button class="zoomed" title={`Zoomed (${shown("zoom")})`} onClick={() => commands.zoom.run(pane)}>Zoomed</button>
          )}
          {button("splitRight", "splitRight", "split")}
          {button("splitDown", "splitDown", "split")}
          {workspace.own ? (
            <button class="dock" aria-label={commands.undock.label} title={`${commands.undock.label} (${shown("undock")})`} onClick={() => commands.undock.run(pane)}>
              <Icon name="dock" />
              <span>{commands.undock.label}</span>
            </button>
          ) : (
            workspace.online.value && (
              <button class="icon undock" aria-label={commands.undock.label} title={`${commands.undock.label} (${shown("undock")})`} onClick={() => commands.undock.run(pane)}>
                <Icon name="undock" />
              </button>
            )
          )}
          {button("closePane", "close")}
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
