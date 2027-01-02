// The keyboard: the prefix and the key after it, the repeating arrows, the Move
// mode and the chords. It listens before anything else does, and what it takes
// reaches neither a terminal nor a field. Nothing here waits on a timer.
import { afterPrefix, atRow, type CommandId, commands, mac, say, shortcut, ui, type Way } from "./commands.ts";
import { beside, layout, type Move, moved, neighbour } from "./model/tree.ts";
import { withCtrl } from "./term/copy.ts";
import type { Workspace } from "./workspace.ts";

/** After an arrow's command, more arrows need no prefix for this long, as tmux's `-r`. */
export const REPEAT_MS = 500;

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "Fn", "OS"]);
/** Keys that go from one item to the next, and where the items are. */
const WALKS = /^(Arrow(Up|Down|Left|Right)|Tab|PageUp|PageDown|Home|End)$/;
const LISTS = ".sidebar, .activity, [role=menu], .tabs, dialog";
const FIELD = "input, textarea";

/**
 * Whether a held key walks on: still in the list or menu it was pressed in, and
 * on nothing that is typed in.
 */
function walks(key: string, from: EventTarget | null, to: EventTarget | null): boolean {
  const list = (at: EventTarget | null) => (at as Element | null)?.closest?.(LISTS);
  return WALKS.test(key) && !!list(to) && list(to) === list(from) && !(to as Element).matches(FIELD);
}

/** Where the keys are their own. */
const OWN = "dialog, [role=menu], .rename, .copy-search";
const AFTER_KEY = ["keypress", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "paste"] as const;

export const isPrefix = (event: KeyboardEvent) =>
  event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "b";

/** What the Move mode does for an arrow: the `Place` that takes the pane one step. */
export function step(tree: Parameters<typeof layout>[0], pane: number, way: Way, recent: readonly number[]): Move | undefined {
  const down = way === "up" || way === "down";
  const before = way === "left" || way === "up";
  const next = neighbour(tree, pane, way, recent);
  if (next !== undefined) {
    // Over one it shares a split with; else onto the near side of the other.
    return { pane, beside: next, down, before: siblings(tree, pane, next, down) ? before : !before };
  }
  // At the edge. Beside others only across the way, it goes under or over one.
  const { panes } = layout(tree);
  const at = panes.get(pane);
  if (!at || (down ? at.h : at.w) < 1) return;
  const other = (down ? (["left", "right"] as const) : (["up", "down"] as const))
    .map((side) => beside(panes, pane, side, recent))
    .find((id) => id !== undefined);
  return other === undefined ? undefined : { pane, beside: other, down, before };
}

/** Whether both are children of one split that runs `down`. */
function siblings({ kind }: Parameters<typeof layout>[0], a: number, b: number, down: boolean): boolean {
  if (kind.case !== "split") return false;
  const { children } = kind.value;
  const direct = (pane: number) => children.some((c) => c.kind.case === "pane" && c.kind.value === pane);
  return (kind.value.down === down && direct(a) && direct(b)) || children.some((c) => siblings(c, a, b, down));
}

/** Takes the keys of the window until the returned function is called. */
export function install(workspace: Workspace): () => void {
  const { arrangement } = workspace;
  /** The last keydown was taken, so what follows from it is too. */
  let eating = false;
  /** A composition that began after the prefix: all of it is the page's. */
  let composing = false;
  /** A dead key was taken: its composition, and a Space that ends it, go nowhere. */
  let tail = false;
  /** Until when arrows repeat without the prefix, on the events' clock. */
  let until = 0;
  /**
   * The keys that are down: where each was pressed, and whether its repeats are
   * to type nothing. Held, a key goes on only where it was pressed.
   */
  const down = new Map<string, { at: EventTarget | null; pane: number; spent?: boolean; again?: CommandId; copy?: boolean }>();
  const codeOf = (event: KeyboardEvent) => event.code || event.key;

  const eat = (event: Event) => {
    const key = event.type === "keydown" && down.get(codeOf(event as KeyboardEvent));
    // A command's or a mode's key does no more while held.
    if (key) key.spent = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    eating = true;
  };
  /** The focused pane's copy mode, if it is on and `at` is the pane's card or terminal. */
  const reading = (at: EventTarget | null) => {
    const el = at as Element | null;
    const pane = arrangement.focused.peek();
    if (!el?.matches?.(".pane, .term textarea") || el.closest(".pane")?.getAttribute("data-pane") !== String(pane)) return;
    const copy = ui.panes.get(pane)?.copy();
    return copy?.on ? copy : undefined;
  };
  const end = () => void (ui.prefix.value = false);
  const run = (id: CommandId | undefined) => {
    if (!id || !commands[id].enabled()) return;
    ui.said.value = undefined;
    commands[id].run();
  };
  /** Commands that lead to a pane: from a card they end in a terminal. */
  const LEADS = /^(left|right|up|down|nextPane|lastPane)$/;
  const resolve = (id: CommandId | undefined, at: number, code?: string) => {
    end();
    // With nowhere to lead to, into this pane's own.
    if (id && LEADS.test(id) && !commands[id].enabled() && document.activeElement?.matches(".pane")) arrangement.focus(arrangement.focused.peek());
    const row = (document.activeElement as Element | null)?.closest<HTMLElement>(".sidebar [data-key]")?.dataset.key;
    if (id && row && atRow(id, row)) ui.said.value = undefined;
    else run(id);
    const key = code ? down.get(code) : undefined;
    if (key && id && commands[id].group === "Resize") key.again = id;
    // `Ctrl+B ←` and its like go on repeating.
    if (id && ["Move", "Resize"].includes(commands[id].group) && commands[id].keys.some((k) => k.key?.startsWith("Arrow"))) {
      until = at + REPEAT_MS;
    }
  };
  const typed = (data: string, at: number) => resolve(afterPrefix({ key: data, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, mac), at);

  /** The Move mode: arrows move, Return keeps, Escape puts it back. */
  const moving = (event: KeyboardEvent) => {
    const mode = ui.moving.peek()!;
    eat(event);
    if (event.key === "Escape") ui.moving.value = undefined;
    else if (event.key === "Enter") {
      ui.moving.value = undefined;
      if (mode.moves.length) void workspace.moves(mode.pane, mode.moves);
    } else if (event.key.startsWith("Arrow")) {
      const way = event.key.slice(5).toLowerCase() as Way;
      const move = step(mode.tree, mode.pane, way, arrangement.recentPanes());
      const tree = move && moved(mode.tree, move);
      if (tree) ui.moving.value = { ...mode, tree, moves: [...mode.moves, move] };
    }
    arrangement.focus(mode.pane);
  };

  const keydown = (event: KeyboardEvent) => {
    const prefix = isPrefix(event);
    // Firefox would open its bookmarks, wherever the keyboard is.
    if (prefix) event.preventDefault();
    eating = false;
    const code = codeOf(event);
    const owner = (event.target as Element | null)?.closest?.(OWN) ?? document.querySelector("dialog, [role=menu]");
    const pane = arrangement.focused.peek();
    const key = down.get(code);
    if (!event.repeat || !key) down.set(code, { at: event.target, pane });
    // Held as the mode ends, it types nothing.
    else if (key.copy && !ui.panes.get(key.pane)?.copy()?.on) return eat(event);
    else if (key.again && !owner && key.at === event.target && key.pane === pane) {
      // An arrow that resizes, for as long as it stays down.
      eat(event);
      return resolve(key.again, event.timeStamp);
    } else if (key.spent || key.pane !== pane || (key.at !== event.target && !walks(event.key, key.at, event.target))) {
      // Arrows that resize or move repeat in their time.
      if (!(event.key.startsWith("Arrow") && event.timeStamp < until)) return eat(event);
    }
    if (composing) {
      if (event.isComposing || event.key === "Process" || event.key === "Unidentified") return eat(event);
      composing = false;
    }
    // The Space that ends a dead key's composition.
    if (tail && (event.key === " " || event.key === "Dead" || event.key === "Process")) {
      if (event.key === " ") tail = false;
      return eat(event);
    }
    if (!MODIFIERS.has(event.key)) tail = false;

    if (event.key === "Escape" && (ui.drag.peek() || ui.resizing.peek())) {
      eat(event);
      ui.resizing.peek()?.();
      return void (ui.drag.value = undefined);
    }
    if (owner) {
      until = 0;
      return end();
    }
    if (ui.moving.peek()) return MODIFIERS.has(event.key) ? undefined : moving(event);

    if (ui.prefix.peek()) {
      if (MODIFIERS.has(event.key)) return;
      eat(event);
      // The prefix, or the key before it, held down.
      if (event.repeat) return;
      if (event.isComposing || event.key === "Process" || event.key === "Unidentified") return void (composing = true);
      if (event.key === "Dead") {
        tail = true;
        // `"` on a layout that composes with it, and a Mac's Option with a letter.
        const meant = event.shiftKey && event.code === "Quote" ? "splitDown" : event.altKey ? afterPrefix(event, mac) : undefined;
        return resolve(meant, event.timeStamp);
      }
      if (prefix) {
        end();
        // Only where it would have been typed to the program: not from the list,
        // nor at a password field.
        if (!(event.target as Element).closest?.(".term")) return;
        return ui.panes.get(arrangement.focused.peek())?.send(Uint8Array.of(2));
      }
      return resolve(afterPrefix(event, mac), event.timeStamp, code);
    }

    if (until) {
      if (MODIFIERS.has(event.key)) return;
      if (event.key.startsWith("Arrow") && event.timeStamp < until) {
        const id = afterPrefix(event, mac);
        if (id) {
          eat(event);
          return resolve(id, event.timeStamp, code);
        }
      }
      until = 0;
    }

    if (prefix) {
      eat(event);
      if (!event.repeat) ui.prefix.value = true;
      return;
    }
    const id = shortcut(event, mac);
    if (id) {
      eat(event);
      // Held down, a shortcut counts once.
      if (!event.repeat) run(id);
      return;
    }
    const copy = reading(event.target);
    if (!copy || MODIFIERS.has(event.key)) return;
    // Nothing reaches the terminal. The browser keeps ⌘, the function keys, and
    // the Ctrl keys the mode has no use for, as the ones that zoom.
    event.stopImmediatePropagation();
    if (event.metaKey || /^F\d+$/.test(event.key) || (event.ctrlKey && !event.altKey && !withCtrl(event))) return;
    event.preventDefault();
    eating = true;
    const held = down.get(code);
    if (held) held.copy = true;
    if (event.isComposing || event.key === "Process" || event.key === "Dead") return;
    copy.key(event, () => say(pane, "The browser refused to copy."));
  };

  const follows = (event: Event) => {
    const mode = ui.moving.peek();
    // With nothing of the page's waiting, a composition that begins is the
    // person's own, whether or not the one before it was seen to end.
    const read = reading(event.target);
    if (event.type === "compositionstart" && !ui.prefix.peek() && !mode && !tail && !read) {
      composing = eating = false;
      return;
    }
    if (!eating && !composing && !tail && !mode && !read && !ui.prefix.peek()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { data, isComposing } = event as InputEvent;
    const ended = event.type === "compositionend";
    const done = ended || event.type === "input";
    // Its first character is the key. The rest of it goes nowhere.
    if (ui.prefix.peek() && composing && done && data) typed(data[0]!, event.timeStamp);
    // What a composition left in a terminal's textarea is not typed after all.
    // Only at its end: cleared during it, Chromium drops it without one.
    if (done && (ended || !isComposing) && event.target instanceof HTMLTextAreaElement) event.target.value = "";
    // Over, or text that was never a composition. Firefox sends an `input` after the end.
    if (composing && (ended || (event.type === "input" && !isComposing))) {
      composing = false;
      eating = true;
      end();
    }
  };
  const keyup = (event: KeyboardEvent) => {
    down.delete(codeOf(event));
    eating = false;
  };
  const blur = () => {
    end();
    until = 0;
    eating = tail = composing = false;
    down.clear();
  };
  const pointer = () => {
    end();
    composing = false;
    until = 0;
    ui.moving.value = undefined;
  };

  addEventListener("keydown", keydown, true);
  addEventListener("keyup", keyup, true);
  addEventListener("pointerdown", pointer, true);
  addEventListener("blur", blur);
  for (const type of AFTER_KEY) addEventListener(type, follows, true);
  return () => {
    removeEventListener("keydown", keydown, true);
    removeEventListener("keyup", keyup, true);
    removeEventListener("pointerdown", pointer, true);
    removeEventListener("blur", blur);
    for (const type of AFTER_KEY) removeEventListener(type, follows, true);
  };
}
