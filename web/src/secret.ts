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
const NOT_SENT: Record<string, string> = {
  secret_ended: STOPPED,
  secret_invalid: "Nothing was sent: it's empty, too long or has control characters.",
  secret_unsupported: "Nothing was sent: this pane can't check its prompt.",
  not_attached: "Nothing was sent: the pane isn't attached.",
  offline: "Nothing was sent: the connection is lost.",
  closed: "The connection was lost, so the password may not have been sent.",
};

const encoder = new TextEncoder();

/** What the field on screen knows. */
export interface Field {
  /** Whether the keyboard is the field's to give back. */
  held(): boolean;
  filled(): boolean;
  clear(): void;
}

export const NO_FIELD: Field = { held: () => false, filled: () => false, clear: () => {} };

export class SecretPrompt {
  readonly open = signal<"checked" | "unchecked" | undefined>(undefined);
  readonly note = signal("");
  /** Whether the field, as it opens, is to take the keyboard. */
  takes = false;
  field = NO_FIELD;

  /**
   * The field's prompt is over, and it stays only to hold the keyboard: what is
   * typed into it goes nowhere, and Return or Esc closes it.
   */
  private over = false;
  private live = false;
  /** The pane asks, and can be answered with a check. */
  private asking = false;
  /** Something was typed since the last Return. */
  private dirty = false;
  /** This prompt got its line: output may bring another that no event announces. */
  private answered = false;
  private sending = false;
  /** Counts closings: a reply for an earlier field is ignored. */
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
      untracked(() => this.changed(state, asksSecret && canCheckSecret));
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
    if (!this.answered || this.open.peek()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.offer(), QUIET_MS);
  }

  openByHand(): void {
    if (this.pane.state.peek() !== "live") return;
    this.takes = true;
    this.open.value ??= this.asking ? "checked" : "unchecked";
  }

  async submit(value: string): Promise<void> {
    const kind = this.open.peek();
    if (!kind) return;
    if (this.over) return this.close(true);
    if (this.sending) return;
    const text = value.endsWith("\n") ? value.slice(0, -1) : value;
    this.note.value = "";
    if (kind === "unchecked") {
      if (this.pane.state.peek() !== "live") return void (this.note.value = NOT_SENT.offline!);
      this.dirty = false;
      this.pane.input(encoder.encode(`${text}\r`));
      return this.close();
    }
    const turn = this.turn;
    this.sending = this.answered = true;
    this.dirty = false;
    try {
      const request = this.pane.secret(encoder.encode(text));
      if (!request) throw new FooError("offline");
      await request;
      if (turn === this.turn) this.close();
    } catch (error) {
      if (turn !== this.turn) return;
      this.sending = this.answered = false;
      const code = error instanceof FooError ? error.code : "closed";
      const why = NOT_SENT[code] ?? `Nothing was sent: ${code}.`;
      // No prompt is left to answer.
      if (code === "secret_ended" || code === "closed") this.keep(why);
      else this.note.value = why;
    }
  }

  /** Esc: closes, and the keyboard goes back to the terminal. */
  cancel(): void {
    this.close(true);
  }

  /** Ctrl-C or Ctrl-D, which are the program's. */
  interrupt(byte: "\x03" | "\x04"): void {
    this.dirty = false;
    if (this.asking) this.answered = true;
    if (this.pane.state.peek() === "live") this.pane.input(encoder.encode(byte));
    this.close(true);
  }

  dispose(): void {
    this.stop();
    this.shut();
  }

  private changed(state: PaneStream["state"]["value"], asks: boolean): void {
    // Between detached and back on screen.
    if (state === "attaching") return;
    if (state !== "live") {
      const was = this.live;
      this.live = this.asking = this.answered = false;
      if (state === "ended") this.lose(SESSION_ENDED);
      else if (was) this.lose(LOST);
      return;
    }
    this.live = true;
    if (asks === this.asking) return;
    this.asking = asks;
    if (asks) return this.offer();
    this.answered = false;
    // The answer to a send says what happened; a field opened by hand is the person's.
    if (!this.sending && this.open.peek() === "checked") this.lose(STOPPED);
  }

  /**
   * The prompt, the pane or the connection is gone. An empty field closes; one
   * being typed into stays, so that the rest reaches no program.
   */
  private lose(why: string): void {
    if (!this.open.peek()) return;
    if (this.over) {
      if (why === SESSION_ENDED && this.note.peek() === STOPPED) this.note.value = why;
    } else if (this.field.filled()) this.keep(why);
    // A send cut off by the connection says for itself what became of it.
    else if (why !== LOST || !this.sending) this.close();
  }

  private keep(why: string): void {
    this.field.clear();
    this.over = this.pane.holding = true;
    this.note.value = why;
  }

  /** A prompt that has had no field yet. */
  private offer(): void {
    if (!this.asking) return;
    this.answered = false;
    if (this.over) {
      // Nothing begun for the old prompt may go to this one.
      this.field.clear();
      this.over = this.pane.holding = false;
      this.note.value = "";
      this.open.value = "checked";
      return;
    }
    if (this.dirty) return;
    this.note.value = "";
    if (this.open.peek()) return;
    this.takes = this.pane.hasKeyboard();
    this.open.value = "checked";
  }

  private close(refocus = this.field.held()): void {
    if (!this.open.peek()) return;
    this.shut();
    if (refocus) this.pane.focus();
    this.pane.released?.();
  }

  private shut(): void {
    clearTimeout(this.timer);
    this.turn++;
    this.sending = this.over = this.pane.holding = false;
    this.open.value = undefined;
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
