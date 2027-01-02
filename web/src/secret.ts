// When the password field is there, and what becomes of its value
// (docs/protocol.md, "Password prompts"). The value is only passed through.
import { effect, type Signal, signal, untracked } from "@preact/signals";
import type { PaneInfo } from "./gen/foo_pb.ts";
import type { PaneStream } from "./pane.ts";
import { FooError } from "./wire/client.ts";

/** Output has to pause this long before a prompt counts as a new one. The host looks after 50 ms. */
const QUIET_MS = 250;

const STOPPED = "The program stopped asking. Nothing was sent.";
const SESSION_ENDED = "The session ended. Nothing was sent.";
const LOST = "The connection was lost. Nothing was sent.";
const START_AGAIN = "Start again: what you had typed was cleared.";
const SENT = "The password was sent. What you typed after it was not.";
const NOT_SENT: Record<string, string> = {
  secret_ended: STOPPED,
  secret_invalid: "Nothing was sent: it's empty, too long or has control characters.",
  secret_unsupported: "Nothing was sent: this pane can't check its prompt.",
  not_attached: "Nothing was sent: the pane isn't attached.",
  offline: "Nothing was sent: the connection is lost.",
  closed: "The connection was lost, so the password may not have been sent.",
};
const ENDED_UNHEARD = "The session ended, so the password may not have been sent.";

const encoder = new TextEncoder();

/** What the field on screen knows. */
export interface Field {
  /** Whether the keyboard is in the field. */
  focused(): boolean;
  /** Whether the keyboard is the field's to give back. */
  held(): boolean;
  filled(): boolean;
  clear(): void;
}

export const NO_FIELD: Field = { focused: () => false, held: () => false, filled: () => false, clear: () => {} };

/**
 * The field's one state. `over`: its prompt is over or its line has gone, and it
 * stays only to hold the keyboard: what is typed into it goes nowhere.
 *
 *              closed    asking       sending      over       byHand
 * new prompt   asking    -            asking       asking     asking
 * its end      -         over/closed  (the reply)  over       over/closed
 * Return       -         sending      -            closed     closed, sent
 * Done         -         -            closed/over  over       -
 * Esc ^C ^D    -         closed       closed       closed     closed
 *
 * A field ends as `over` if it has the keyboard or holds text, else closed.
 */
type State = "closed" | "asking" | "sending" | "over" | "byHand";

export class SecretPrompt {
  readonly open = signal<"checked" | "unchecked" | undefined>(undefined);
  readonly note = signal("");
  /** Whether the field, as it opens, is to take the keyboard. */
  takes = false;
  field = NO_FIELD;

  private state: State = "closed";
  /** The pane asks, and can be answered with a check. */
  private asking = false;
  /** What the pane last said, which may be older than the screen. */
  private said = false;
  /** Something was typed since the last Return. */
  private dirty = false;
  /** This prompt got its line: output may bring another that no event announces. */
  private answered = false;
  /** Text was cleared from the field, which its next prompt says. */
  private cleared = false;
  /** Counts the fields: a reply for an earlier one is ignored. */
  private turn = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly stop: () => void;

  constructor(
    private readonly pane: PaneStream,
    info: Signal<PaneInfo>,
  ) {
    this.stop = effect(() => {
      const state = pane.state.value;
      const { asksSecret, canCheckSecret } = info.value;
      untracked(() => {
        if (asksSecret) pane.prompted?.();
        this.changed(state, asksSecret && canCheckSecret);
      });
    });
  }

  /** What the person typed or pasted into the terminal. */
  typed(bytes: Uint8Array): void {
    // Mouse reports are input too, but nobody typed them.
    if (!bytes.length || (bytes[0] === 0x1b && bytes[1] === 0x5b && (bytes[2] === 0x3c || (bytes[2] === 0x4d && bytes.length === 6)))) return;
    // Return, Ctrl-C, Ctrl-D.
    const end = Math.max(bytes.lastIndexOf(13), bytes.lastIndexOf(3), bytes.lastIndexOf(4));
    this.dirty = end < bytes.length - 1;
    if (end >= 0 && this.asking) this.answered = true;
  }

  /** The terminal has processed output. */
  printed(): void {
    if (!this.answered || (this.state !== "closed" && this.state !== "over")) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.offer(), QUIET_MS);
  }

  openByHand(): void {
    if (this.pane.state.peek() !== "live") return;
    clearTimeout(this.timer);
    this.pane.prompted?.();
    this.takes = true;
    if (this.state === "closed") this.to(this.asking ? "asking" : "byHand");
  }

  async submit(value: string): Promise<void> {
    if (this.state === "closed" || this.state === "sending") return;
    if (this.state === "over") return this.close(true);
    clearTimeout(this.timer);
    const text = value.endsWith("\n") ? value.slice(0, -1) : value;
    this.note.value = "";
    if (this.state === "byHand") {
      if (this.pane.state.peek() !== "live") return void (this.note.value = NOT_SENT.offline!);
      this.dirty = false;
      this.pane.input(encoder.encode(`${text}\r`));
      return this.close();
    }
    const turn = this.turn;
    this.to("sending");
    this.answered = true;
    this.dirty = false;
    try {
      const request = this.pane.secret(encoder.encode(text));
      if (!request) throw new FooError("offline");
      await request;
      if (turn !== this.turn) return;
      // Typed on, or the field has since lost its prompt: it keeps the keyboard.
      if ((this.state as State) === "over" || this.field.filled()) this.keep(SENT);
      else this.close();
    } catch (error) {
      if (turn !== this.turn) return;
      this.answered = false;
      const code = error instanceof FooError ? error.code : "closed";
      const why = NOT_SENT[code] ?? `Nothing was sent: ${code}.`;
      // With no prompt left to answer, it only waits to be dismissed.
      if ((this.state as State) === "over" || !this.asking || code === "secret_ended" || code === "closed") return this.keep(why);
      this.to("asking");
      this.note.value = why;
    }
  }

  /** Esc: closes, and the keyboard goes back to the terminal. */
  cancel(): void {
    this.close(true);
  }

  /** Ctrl-C or Ctrl-D: the program's, unless the field's prompt is over. */
  interrupt(byte: "\x03" | "\x04"): void {
    if (this.state !== "over") {
      this.dirty = false;
      if (this.asking) this.answered = true;
      if (this.pane.state.peek() === "live") this.pane.input(encoder.encode(byte));
    }
    this.close(true);
  }

  dispose(): void {
    this.stop();
    this.shut();
  }

  private changed(state: PaneStream["state"]["value"], asks: boolean): void {
    const news = asks !== this.said;
    this.said = asks;
    if (state === "offline" || state === "ended") {
      this.asking = this.answered = false;
      return this.lose(state === "ended" ? SESSION_ENDED : LOST);
    }
    // Between detached and back on screen only news counts, and opens nothing.
    if (state === "attaching" && (!news || (asks && this.state === "closed"))) return;
    if (asks === this.asking) return;
    this.asking = asks;
    if (asks) return this.offer();
    this.answered = false;
    // The answer to a send says what happened.
    if (this.state !== "sending") this.lose(STOPPED);
  }

  /** The prompt, the pane or the connection is gone. */
  private lose(why: string): void {
    if (this.state === "closed") return;
    if (this.state === "over") {
      if (why === SESSION_ENDED && this.note.peek() === STOPPED) this.note.value = why;
    } else if (why === LOST && this.state === "sending" && !this.field.filled()) {
      // The send, cut off, says for itself what became of it.
    } else if (this.field.filled() || this.field.focused()) {
      // With its answer still out, the password may have reached the program.
      const unheard = this.state === "sending";
      this.keep(unheard ? (why === LOST ? NOT_SENT.closed! : ENDED_UNHEARD) : why);
    }
    // Only the person gives the keyboard back to a terminal.
    else this.close(false);
  }

  private keep(why: string): void {
    this.empty();
    this.to("over");
    this.note.value = why;
  }

  /** A prompt that has had no field yet. */
  private offer(): void {
    // Quiet output armed it for the prompt before this one.
    clearTimeout(this.timer);
    if (!this.asking) return;
    this.answered = false;
    if (this.state === "closed") {
      if (this.dirty) return;
      this.takes = this.pane.hasKeyboard();
      this.note.value = "";
      return this.to("asking");
    }
    // Nothing begun in this field may go to the new prompt.
    this.empty();
    this.turn++;
    this.to("asking");
    this.note.value = this.cleared ? START_AGAIN : "";
    this.cleared = false;
  }

  private empty(): void {
    this.cleared ||= this.field.filled();
    this.field.clear();
  }

  private to(state: State): void {
    this.state = state;
    this.pane.field.value = state !== "closed";
    this.pane.holding = state === "over";
    if (state === "closed") this.open.value = undefined;
    else if (state === "asking") this.open.value = "checked";
    else if (state === "byHand") this.open.value = "unchecked";
  }

  private close(refocus = this.field.held()): void {
    if (this.state === "closed") return;
    this.shut();
    if (refocus) this.pane.focus();
    this.pane.released?.();
  }

  private shut(): void {
    clearTimeout(this.timer);
    this.turn++;
    this.cleared = false;
    this.to("closed");
    this.note.value = "";
  }
}

interface Size {
  width: number;
  height: number;
}

/**
 * Where the field goes: at the cursor, below its line, or above it when there is
 * no room, and inside `room`. It never covers the line itself.
 */
export function placement(line: { x: number; y: number; height: number }, room: Size, field: Size): { left: number; top: number } {
  const GAP = 4;
  const left = Math.max(GAP, Math.min(line.x, room.width - field.width - GAP));
  const below = line.y + line.height + GAP;
  const above = line.y - field.height - GAP;
  const fits = below + field.height <= room.height - GAP;
  // With room on neither side it is cut off rather than laid over the line.
  const more = room.height - line.y - line.height > line.y;
  return { left, top: fits || (above < GAP && more) ? below : above };
}
