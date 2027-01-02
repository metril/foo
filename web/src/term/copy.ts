// Copy mode: reading back, searching and copying by keyboard, with tmux's keys.
// The selection is xterm.js's own, so what is copied is what the mouse copies.
// Nothing here is sent anywhere.
import { batch, signal } from "@preact/signals";
import type { IMarker, Terminal } from "@xterm/xterm";

/** tmux's `word-separators`. */
const SEPARATORS = "!\"#$%&'()*+,-./:;<=>?@[\\]^`{|}~";
/** Lines a notch of the wheel moves, where xterm.js would give it to the program. */
const NOTCH = 3;
/** A search lets the page have its turn after this long. */
const SLICE_MS = 12;

/** A row's characters: the columns they start in, and by column what each is and how wide. */
interface Row {
  columns: number[];
  chars: string[];
  widths: number[];
  /** See `end`. */
  end?: number;
}
interface Pos {
  x: number;
  y: number;
}
/**
 * A place that output and a new width leave on its text: the marked first row of
 * a wrapped line, and the characters into it. On the alternate screen, which
 * has no history, the place on it.
 */
type Place = Pos | Held;
interface Held {
  mark: IMarker;
  at: number;
  /**
   * Where it was last seen, for when an erase takes the mark: the row, the
   * column and the width then, and a mark on the newest line of the history,
   * which no erase takes and which moves as old lines are dropped.
   */
  row: number;
  x: number;
  cols: number;
  ref?: IMarker;
  refRow: number;
}
/** Lines as they were before a reset, to be found in what comes after. */
interface Passage {
  lines: string[];
  /** Which of them is the place's, and the characters into it. */
  index: number;
  at: number;
  /** How many lines from the end it was. */
  back: number;
}
/** Lines on each side of a place that tell its line from others like it. */
const NEIGHBOURS = 2;

interface State {
  /** Unset once its text is gone with the screen: the oldest line. */
  cursor?: Place;
  /** Where the selection began. */
  anchor?: Place;
  /** Whole lines are selected. */
  lines: boolean;
  /** The column that up and down try for. */
  goal: number;
  /** The cursor's place on screen. */
  x: number;
  y: number;
  alternate: boolean;
  /** Entered while the screen was being written anew: its cursor is not there yet. */
  early: boolean;
}

/** What the mode does with Ctrl and no other key; the rest of those are the browser's. */
export const withCtrl = ({ key, code, shiftKey }: Pick<KeyboardEvent, "key" | "code" | "shiftKey">) =>
  shiftKey ? code === "KeyC" : code === "Space" || /^[acdefnprsuvw]$/i.test(key);

export type Key = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "repeat">;

export interface CopyHost {
  /** The page's one way to the clipboard, called in the key's own event. */
  clip(text: string): Promise<void>;
  /** The mode began or ended. */
  changed(on: boolean): void;
}

export class CopyMode {
  /** As tmux writes it: lines scrolled back of all there are. Unset outside the mode. */
  readonly place = signal<{ at: number; of: number } | undefined>(undefined);
  readonly search = signal<{ down: boolean; missed: boolean } | undefined>(undefined);
  /** For a screen reader. */
  readonly said = signal("");

  private state?: State;
  private last?: { query: string; down: boolean };
  /** Output was parsed in this task, so a scroll of it is not the person's. */
  private parsed = false;
  /** The rest of a long search. */
  private rest?: ReturnType<typeof setTimeout>;
  /** Each row's characters, until the buffer changes: a word or a long line asks many times. */
  private readonly rows = new Map<number, Row>();
  /** What was read before a reset. */
  private sought?: { cursor: Passage; anchor?: Passage; selected: string };
  /** Screens that are being written in place of this one. */
  private writing = 0;
  /** Output has yet to be drawn. */
  private undrawn = false;
  private readonly cursor = document.createElement("div");
  private readonly stops: (() => void)[];

  constructor(
    private readonly term: Terminal,
    private readonly el: HTMLElement,
    private readonly host: CopyHost,
  ) {
    this.cursor.className = "copy-cursor";
    const listeners = [
      term.onWriteParsed(() => {
        this.rows.clear();
        if (!this.state) return;
        this.parsed = this.undrawn = true;
        queueMicrotask(() => (this.parsed = false));
        this.sync();
      }),
      // xterm.js may bring its scrollbar up to date only as it draws.
      term.onRender(() => {
        if (!this.state || this.writing) return;
        if (this.undrawn) this.scroll();
        this.undrawn = false;
        this.draw();
      }),
      // A wheel or the scrollbar: the cursor stays in sight.
      term.onScroll(() => this.state && queueMicrotask(() => this.parsed || this.adopt())),
    ];
    let from: Pos | undefined;
    // A program that follows the mouse hears none of it: xterm.js would also
    // jump to the end as it reports it. Shift selects, as outside the mode.
    const kept = (event: MouseEvent) => {
      if (!this.state || event.shiftKey || term.modes.mouseTrackingMode === "none") return false;
      event.preventDefault();
      event.stopImmediatePropagation();
      return true;
    };
    const down = (event: MouseEvent) => {
      const state = this.state;
      from = state && event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
      if (kept(event)) term.focus();
      if (!from || !state?.anchor) return;
      // The mouse's selection takes over.
      this.drop();
      term.clearSelection();
    };
    const up = (event: MouseEvent) => {
      if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) < 4) this.click(event);
      from = undefined;
    };
    const wheel = (event: WheelEvent) => {
      // Else xterm.js scrolls, and the scroll is heard.
      if (!this.state || event.shiftKey || (term.modes.mouseTrackingMode === "none" && !this.state.alternate)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const by = Math.sign(event.deltaY) * NOTCH;
      // Its own screen has no history to scroll: the cursor goes alone.
      if (by) this.state.alternate ? this.vertical(by) : term.scrollLines(by);
    };
    el.addEventListener("mousedown", down, true);
    el.addEventListener("mousemove", kept, true);
    el.addEventListener("mouseup", up);
    el.addEventListener("wheel", wheel, { capture: true, passive: false });
    this.stops = [
      ...listeners.map((listener) => () => listener.dispose()),
      () => {
        el.removeEventListener("mousedown", down, true);
        el.removeEventListener("mousemove", kept, true);
        el.removeEventListener("mouseup", up);
        el.removeEventListener("wheel", wheel, true);
      },
    ];
  }

  get on(): boolean {
    return this.state !== undefined;
  }

  enter(): void {
    if (this.state) return;
    this.start();
    (this.term.element?.querySelector(".xterm-screen") ?? this.el).append(this.cursor);
    this.cursor.hidden = this.writing > 0;
    this.host.changed(true);
    this.said.value = "Copy mode";
    this.sync();
  }

  /** At the program's cursor. */
  private start(): void {
    this.rows.clear();
    const { cursorX, cursorY, baseY, viewportY, type } = this.term.buffer.active;
    // Scrolled back by the mouse, what is on screen stays there.
    const y = Math.max(viewportY, Math.min(baseY + cursorY, viewportY + this.term.rows - 1));
    const p = this.lead({ x: Math.min(cursorX, this.term.cols - 1), y });
    this.state = { lines: false, goal: p.x, x: p.x, y: y - viewportY, alternate: type === "alternate", early: this.writing > 0 };
    this.state.cursor = this.hold(p);
  }

  leave(): void {
    if (!this.state) return;
    this.halt();
    // The keyboard does not go with the search field.
    if (this.search.peek() && document.activeElement?.matches(".copy-search")) this.term.focus();
    this.release(this.state.cursor);
    this.drop();
    this.sought = this.state = undefined;
    this.cursor.remove();
    this.term.clearSelection();
    this.scrollTo(this.term.buffer.active.baseY);
    this.host.changed(false);
    batch(() => {
      this.place.value = this.search.value = undefined;
      this.said.value = "";
    });
  }

  /** Another screen is to be written in this one's place, until `restored`: what is shown waits. */
  restoring(): void {
    this.writing++;
  }

  /** The screen is to be reset: what was read is noted, to be looked for in what comes. */
  lost(): void {
    const state = this.state;
    if (!state) return;
    this.rows.clear();
    if (!this.sought && state.cursor && !state.alternate) {
      this.sought = {
        cursor: this.passage(state.cursor),
        anchor: state.anchor && this.passage(state.anchor),
        selected: this.term.getSelection(),
      };
    }
    this.release(state.cursor);
    this.drop();
    state.cursor = undefined;
  }

  /**
   * What replaces the screen is there. Where the lines are not found: the oldest
   * line. The selection stays only on the very text it had.
   */
  restored(): void {
    if (--this.writing) return;
    const state = this.state;
    if (!state) return;
    this.rows.clear();
    const { sought } = this;
    this.sought = undefined;
    const found = sought && !state.alternate ? this.lookFor(sought) : [];
    const [cursor, anchor] = found;
    this.release(state.cursor);
    this.drop();
    if (state.early) {
      this.start();
      return this.sync();
    }
    if (!cursor) state.y = 0;
    else if (anchor) state.anchor = this.hold(anchor);
    state.cursor = this.hold(cursor ?? { x: 0, y: 0 });
    this.sync();
    if (state.anchor && this.term.getSelection() !== sought?.selected) {
      this.drop();
      this.term.clearSelection();
    }
  }

  dispose(): void {
    this.leave();
    this.stops.forEach((stop) => stop());
  }

  /**
   * A page up or down, the cursor keeping its row. Where the view cannot scroll
   * that far, the row takes the whole step, as tmux does.
   */
  page(way: 1 | -1, half = false): void {
    const { rows } = this.term;
    const by = way * Math.max(1, half ? Math.floor(rows / 2) : rows - 2);
    const { viewportY, baseY } = this.term.buffer.active;
    const row = this.at().y - viewportY;
    const top = clamp(viewportY + by, 0, baseY);
    const y = top + (top === viewportY + by ? row : clamp(row + by, 0, rows - 1));
    this.move(this.column(y), top, false);
  }

  /** One of the mode's keys. Any other does nothing. */
  key(event: Key, refused: () => void): void {
    const state = this.state;
    if (!state) return;
    this.halt();
    this.rows.clear();
    const { ctrlKey, altKey, shiftKey, code, repeat } = event;
    // AltGr, which some systems give as Ctrl and Alt, makes characters.
    const altGr = ctrlKey && altKey && event.key.length === 1;
    const held = !altGr && (ctrlKey || altKey);
    let { key } = event;
    if (held) {
      if (ctrlKey && shiftKey && code === "KeyC") key = "copy";
      else if (ctrlKey && !altKey) key = `C-${code === "Space" ? " " : key.toLowerCase()}`;
      // By the key, as a Mac's Option makes another character of it.
      else if (altKey && !ctrlKey && (code === "KeyW" || code === "KeyV")) key = code === "KeyW" ? "y" : "M-v";
      else return;
    }
    switch (key) {
      case "ArrowLeft":
      case "h":
        return this.along(this.prev(this.at()));
      case "ArrowRight":
      case "l":
        return this.along(this.next(this.at()));
      case "ArrowUp":
      case "k":
      case "C-p":
        return this.vertical(-1);
      case "ArrowDown":
      case "j":
      case "C-n":
        return this.vertical(1);
      case "w":
      case "W":
        return this.along(this.word(this.at(), key === "W"));
      case "b":
      case "B":
        return this.along(this.back(this.at(), key === "B"));
      case "e":
      case "E":
        return this.along(this.wordEnd(this.at(), key === "E"));
      case "H":
        return this.onScreen(0);
      case "M":
        return this.onScreen(Math.floor((this.term.rows - 1) / 2));
      case "L":
        return this.onScreen(this.term.rows - 1);
      case "J":
        return this.line(1);
      case "K":
        return this.line(-1);
      case "{":
        return this.paragraph(-1);
      case "}":
        return this.paragraph(1);
      case "0":
      case "Home":
      case "C-a":
        return this.along({ x: 0, y: this.first(this.at().y) });
      case "^":
        return this.along(this.blankless(this.first(this.at().y)));
      case "$":
      case "End":
      case "C-e":
        return this.toEnd(this.lastRow(this.at().y));
      case "PageUp":
      case "M-v":
        return this.page(-1);
      case "PageDown":
      case "C-f":
      case "C-v":
        return this.page(1);
      case "C-u":
        return this.page(-1, true);
      case "C-d":
        return this.page(1, true);
      case "g":
        return this.along({ x: 0, y: 0 });
      case "G":
        return this.toEnd(this.term.buffer.active.length - 1);
      case "n":
        return this.again(false);
      case "N":
        return this.again(true);
    }
    // The rest count once however long they are held.
    if (repeat) return;
    switch (key) {
      case " ":
      case "v":
      case "C- ":
        return this.select(false);
      case "V":
        return this.select(true);
      case "o":
        return this.otherEnd();
      case "D":
        this.select(false);
        this.toEnd(this.lastRow(this.at().y));
        return this.copy(true, refused);
      case "Enter":
      case "y":
      case "C-w":
        return this.copy(true, refused);
      case "copy":
        return this.copy(false, refused);
      case "/":
      case "C-s":
        return void (this.search.value = { down: true, missed: false });
      case "?":
      case "C-r":
        return void (this.search.value = { down: false, missed: false });
      case "Escape":
        if (!state.anchor && !this.term.hasSelection()) return this.leave();
        this.drop();
        return this.term.clearSelection();
      case "q":
      case "C-c":
        return this.leave();
    }
  }

  private toEnd(y: number): void {
    this.along({ x: this.end(y), y });
  }

  private onScreen(row: number): void {
    const { viewportY, length } = this.term.buffer.active;
    this.along({ x: 0, y: Math.min(viewportY + row, length - 1) });
  }

  /** The view a line up or down, the cursor keeping its row on screen. */
  private line(by: 1 | -1): void {
    const { viewportY, baseY } = this.term.buffer.active;
    const top = clamp(viewportY + by, 0, baseY);
    if (top !== viewportY) this.move(this.column(this.at().y + by), top);
  }

  /** To the empty line before or after the text here, or next to it. */
  private paragraph(by: 1 | -1): void {
    const last = by < 0 ? 0 : this.term.buffer.active.length - 1;
    const empty = (y: number) => !this.wrapped(y + 1) && !this.end(y) && !this.char({ x: 0, y }).trim();
    let { y } = this.at();
    while (y !== last && empty(y)) y += by;
    while (y !== last && !empty(y)) y += by;
    // Down, to the line's end, as tmux.
    if (by > 0) return this.toEnd(y);
    this.along({ x: 0, y });
  }

  private otherEnd(): void {
    const state = this.state!;
    if (!state.anchor) return;
    const to = this.resolve(state.anchor);
    const from = this.at();
    this.drop();
    state.anchor = this.hold(from);
    this.along(to);
  }

  /**
   * Goes to the next place with the words; false if there is none. A promise of
   * that if there is too much to read at once.
   */
  find(query: string, down: boolean): boolean | Promise<boolean> {
    this.last = { query, down };
    return this.seek(query, down);
  }

  /** Gives up a search that is still reading. */
  halt(): void {
    clearTimeout(this.rest);
  }

  private again(reverse: boolean): void {
    if (this.last) void this.seek(this.last.query, this.last.down !== reverse);
  }

  private seek(query: string, down: boolean): boolean | Promise<boolean> {
    this.halt();
    if (!this.state || !query) return false;
    const search = this.reading(query, down);
    const first = search.next();
    if (first.done) return first.value;
    return new Promise((done) => {
      const more = () => {
        const next = search.next();
        if (next.done) done(next.value);
        else this.rest = setTimeout(more);
      };
      this.rest = setTimeout(more);
    });
  }

  /** The search, in slices. Upper and lower case are the same unless the words have a capital. */
  private *reading(query: string, down: boolean): Generator<undefined, boolean> {
    const fold = query === query.toLowerCase();
    const cased = (text: string) => (fold ? lower(text) : text);
    const needle = cased(query);
    const from = this.at();
    const offset = this.offset(from);
    const { type } = this.term.buffer.active;
    let start = this.first(from.y);
    let began = performance.now();
    // From the cursor's line round to it again.
    for (let y = start, again = false, read = 1; ; read++) {
      const text = cased(this.textOf(y));
      if (text.includes(needle)) {
        let hits = this.offsets(y, text, needle);
        if (y === start && !again) hits = hits.filter((at) => (down ? at > offset : at < offset));
        const hit = down ? hits[0] : hits.at(-1);
        if (hit !== undefined) {
          this.along(this.posAt(y, hit));
          return true;
        }
      }
      if (y === start && again) return false;
      const { length } = this.term.buffer.active;
      y = down ? this.lastRow(y) + 1 : y - 1;
      if (y >= length) y = 0;
      y = this.first(y < 0 ? length - 1 : y);
      again ||= y === start;
      if (read % 256 || performance.now() - began < SLICE_MS) continue;
      // Output meanwhile may drop lines: both places go with their text.
      const held = [y, start].map((row) => this.hold({ x: 0, y: row }));
      yield;
      [y, start] = held.map((place) => this.first(this.resolve(place).y)) as [number, number];
      held.forEach((place) => this.release(place));
      // The program changed screens: nothing of this is there to find.
      if (this.term.buffer.active.type !== type) return false;
      began = performance.now();
    }
  }

  // The state, and what is shown of it.

  private at(): Pos {
    return this.resolve(this.state?.cursor);
  }

  private resolve(place: Place | undefined): Pos {
    if (!place) return { x: 0, y: 0 };
    const { length } = this.term.buffer.active;
    if (!("mark" in place)) return this.lead({ x: Math.min(place.x, this.term.cols - 1), y: Math.min(place.y, length - 1) });
    if (place.mark.line >= 0) {
      const p = this.posAt(place.mark.line, place.at);
      // A line that got shorter at the same width lost rows to an erase.
      if (!p.short || place.cols !== this.term.cols) return p;
    }
    // Erased, and the row is still there, or dropped from the history.
    const y = place.row - this.dropped(place);
    const p = y < 0 ? { x: 0, y: 0 } : this.lead({ x: Math.min(place.x, this.term.cols - 1), y: Math.min(y, length - 1) });
    place.mark.dispose();
    place.mark = this.mark(this.first(p.y));
    place.at = this.offset(p);
    this.note(place, p);
    return p;
  }

  /** How many lines the history has dropped since the place was noted. */
  private dropped({ ref, refRow, row }: Held): number {
    // A mark that is gone was itself dropped, and all above it.
    if (ref) return ref.line < 0 ? refRow + 1 : refRow - ref.line;
    // With no history then, only one that has filled up since has dropped any.
    const { length } = this.term.buffer.active;
    return length < this.term.rows + (this.term.options.scrollback ?? 0) ? 0 : row + 1;
  }

  private mark(y: number): IMarker {
    const { baseY, cursorY } = this.term.buffer.active;
    return this.term.registerMarker(y - baseY - cursorY);
  }

  private note(place: Held, p: Pos): void {
    const { baseY } = this.term.buffer.active;
    place.row = p.y;
    place.x = p.x;
    place.cols = this.term.cols;
    if (place.ref && place.ref.line === baseY - 1) place.refRow = baseY - 1;
    else {
      place.ref?.dispose();
      place.ref = baseY ? this.mark(baseY - 1) : undefined;
      place.refRow = baseY - 1;
    }
  }

  private hold(p: Pos): Place {
    if (this.term.buffer.active.type === "alternate") return p;
    const place: Held = { mark: this.mark(this.first(p.y)), at: this.offset(p), row: 0, x: 0, cols: 0, refRow: 0 };
    this.note(place, p);
    return place;
  }

  private release(place: Place | undefined): void {
    if (!place || !("mark" in place)) return;
    place.mark.dispose();
    place.ref?.dispose();
  }

  /** Notes where the place is now. */
  private seen(place: Place | undefined): void {
    if (place && "mark" in place) this.note(place, this.resolve(place));
  }

  // Finding what was read again.

  /** The first row of each line. */
  private starts(): number[] {
    const starts: number[] = [];
    for (let y = 0; y < this.term.buffer.active.length; y++) if (!this.wrapped(y)) starts.push(y);
    return starts;
  }

  private passage(place: Place): Passage {
    const p = this.resolve(place);
    const starts = this.starts();
    const { baseY, cursorY } = this.term.buffer.active;
    const here = Math.max(0, starts.indexOf(this.first(p.y)));
    // Not the line the program is on, which may have gone on since, nor those below.
    const writing = starts.indexOf(this.first(baseY + cursorY));
    const from = Math.max(0, here - NEIGHBOURS);
    const to = Math.max(here + 1, Math.min(here + NEIGHBOURS + 1, writing));
    return {
      lines: starts.slice(from, to).map((y) => this.textOf(y).trimEnd()),
      index: here - from,
      at: this.offset(p),
      back: starts.length - here,
    };
  }

  /** Where the cursor's line and the selection's are now, if that can be told. */
  private lookFor({ cursor, anchor }: { cursor: Passage; anchor?: Passage }): (Pos | undefined)[] {
    const starts = this.starts();
    const texts = starts.map((y) => this.textOf(y).trimEnd());
    return [cursor, anchor].map((sought) => {
      if (!sought) return;
      const { lines, index, at, back } = sought;
      let found: number | undefined;
      let count = 0;
      const off = (i: number) => Math.abs(texts.length - i - back);
      for (let i = index; i - index + lines.length <= texts.length; i++) {
        if (!lines.every((line, k) => texts[i - index + k] === line)) continue;
        count++;
        if (found === undefined || off(i) < off(found)) found = i;
      }
      // Several among lines all alike: any would be a guess.
      if (found === undefined || (count > 1 && new Set(lines).size === 1)) return;
      return this.posAt(starts[found]!, at);
    });
  }

  private drop(): void {
    if (!this.state) return;
    this.release(this.state.anchor);
    this.state.anchor = undefined;
  }

  /** The cursor to `p`, scrolled so that the row `top` is the first, or as near as shows it. */
  private move(p: Pos, top = this.term.buffer.active.viewportY, say = true): void {
    const state = this.state!;
    const before = this.at();
    this.release(state.cursor);
    state.cursor = this.hold(p);
    state.x = p.x;
    state.y = p.y - clamp(top, p.y - this.term.rows + 1, p.y);
    this.sync();
    if (say && p.y !== before.y) {
      const line = this.term.buffer.active.getLine(p.y)?.translateToString(true) ?? "";
      // The same line again is said again.
      this.said.value = line === this.said.peek() ? `${line}\u00a0` : line;
    }
  }

  /** Along the text, which sets the column for up and down. */
  private along(p: Pos): void {
    this.state!.goal = p.x;
    this.move(p);
  }

  private column(y: number): Pos {
    return this.lead({ x: Math.min(this.state!.goal, this.end(y)), y });
  }

  private vertical(by: number): void {
    const { length } = this.term.buffer.active;
    this.move(this.column(clamp(this.at().y + by, 0, length - 1)));
  }

  /** What was read where it was on screen, after output or a new size. */
  private sync(): void {
    const state = this.state;
    if (!state || this.writing) return;
    const { type } = this.term.buffer.active;
    if (state.alternate !== (type === "alternate")) {
      // The program changed screens: the same place on the other.
      this.release(state.cursor);
      this.drop();
      state.alternate = type === "alternate";
      const y = Math.min(this.term.buffer.active.viewportY + state.y, this.term.buffer.active.length - 1);
      state.cursor = this.hold(this.lead({ x: Math.min(state.x, this.term.cols - 1), y }));
    }
    state.cursor ??= this.hold({ x: 0, y: 0 });
    this.seen(state.cursor);
    this.seen(state.anchor);
    const top = this.scroll();
    const { baseY } = this.term.buffer.active;
    this.place.value = { at: baseY - top, of: baseY };
    this.paint();
    this.draw();
  }

  /** Scrolls to where the cursor is on its row of the screen, and says the first row. */
  private scroll(): number {
    const state = this.state!;
    const p = this.at();
    const { baseY, viewportY } = this.term.buffer.active;
    const top = clamp(p.y - Math.min(state.y, this.term.rows - 1), 0, baseY);
    state.x = p.x;
    state.y = p.y - top;
    if (top !== viewportY) this.scrollTo(top);
    return top;
  }

  /** xterm.js counts from where its scrollbar is, which may be behind; after one try it is not. */
  private scrollTo(line: number): void {
    for (let i = 0; i < 2 && this.term.buffer.active.viewportY !== line; i++) this.term.scrollToLine(line);
  }

  /** The person scrolled: the cursor goes along to stay in sight. */
  private adopt(): void {
    const state = this.state;
    if (!state || this.writing) return;
    const { viewportY, baseY } = this.term.buffer.active;
    const p = this.at();
    const y = clamp(p.y, viewportY, viewportY + this.term.rows - 1);
    if (y !== p.y) this.move(this.column(y), viewportY);
    else state.y = p.y - viewportY;
    this.place.value = { at: baseY - viewportY, of: baseY };
    this.draw();
  }

  private click(event: MouseEvent): void {
    const screen = this.term.element?.querySelector(".xterm-screen");
    if (!this.state || !screen) return;
    this.halt();
    const { left, top, width, height } = screen.getBoundingClientRect();
    const { cols, rows } = this.term;
    const x = clamp(Math.floor(((event.clientX - left) / width) * cols), 0, cols - 1);
    const y = clamp(Math.floor(((event.clientY - top) / height) * rows), 0, rows - 1);
    const row = Math.min(this.term.buffer.active.viewportY + y, this.term.buffer.active.length - 1);
    this.along(this.lead({ x, y: row }));
  }

  private draw(): void {
    const { viewportY } = this.term.buffer.active;
    const { cols, rows } = this.term;
    const p = this.at();
    const y = p.y - viewportY;
    this.cursor.hidden = y < 0 || y >= rows;
    const wide = this.cell(p.x, p.y)?.getWidth() === 2 ? 2 : 1;
    Object.assign(this.cursor.style, {
      left: `${(p.x / cols) * 100}%`,
      top: `${(y / rows) * 100}%`,
      width: `${(wide / cols) * 100}%`,
      height: `${100 / rows}%`,
    });
  }

  private select(lines: boolean): void {
    const state = this.state!;
    this.drop();
    state.lines = lines;
    state.anchor = this.hold(this.at());
    this.paint();
  }

  /** The selection from where it began to the cursor. */
  private paint(): void {
    const state = this.state!;
    if (!state.anchor) return;
    let a = this.resolve(state.anchor);
    let b = this.at();
    if (a.y > b.y || (a.y === b.y && a.x > b.x)) [a, b] = [b, a];
    if (state.lines) return this.term.selectLines(this.first(a.y), this.lastRow(b.y));
    const end = b.x + (this.cell(b.x, b.y)?.getWidth() || 1);
    this.term.select(a.x, a.y, (b.y - a.y) * this.term.cols + end - a.x);
  }

  /** What is selected, by the keys or the mouse; then out of the mode if `leave`. */
  private copy(leave: boolean, refused: () => void): void {
    const text = this.term.getSelection();
    // Nothing selected leaves the clipboard as it was.
    if (!text) return void (leave && this.leave());
    const state = this.state;
    this.host.clip(text).then(
      () => leave && this.state === state && this.leave(),
      () => this.state === state && refused(),
    );
  }

  // The text: rows of cells, and rows that are one line wrapped.

  private cell(x: number, y: number) {
    return this.term.buffer.active.getLine(y)?.getCell(x);
  }

  private wrapped(y: number): boolean {
    return !!this.term.buffer.active.getLine(y)?.isWrapped;
  }

  private first(y: number): number {
    while (y > 0 && this.wrapped(y)) y--;
    return y;
  }

  private lastRow(y: number): number {
    while (this.wrapped(y + 1)) y++;
    return y;
  }

  /** The row's last cell was left empty, as a wide character did not fit. */
  private padded(y: number): boolean {
    return this.wrapped(y + 1) && this.cell(this.term.cols - 1, y)?.getChars() === "" && this.cell(0, y + 1)?.getWidth() === 2;
  }

  /** The columns of the row's characters. */
  private columns(y: number): number[] {
    return this.row(y).columns;
  }

  /** Read once, as making a cell object for every look is what is slow. */
  private row(y: number): Row {
    let row = this.rows.get(y);
    if (row) return row;
    const line = this.term.buffer.active.getLine(y);
    const most = this.term.cols - (this.padded(y) ? 1 : 0);
    row = { columns: [], chars: [], widths: [] };
    const cell = this.term.buffer.active.getNullCell();
    for (let x = 0; x < most; x++) {
      const width = line?.getCell(x, cell)?.getWidth();
      if (!width) continue;
      row.columns.push(x);
      row.chars[x] = cell.getChars() || " ";
      row.widths[x] = width;
    }
    this.rows.set(y, row);
    return row;
  }

  private offset({ x, y }: Pos): number {
    let at = 0;
    for (let row = this.first(y); row < y; row++) at += this.columns(row).length;
    return at + this.columns(y).filter((column) => column < x).length;
  }

  /** `short`: the line ends before that many characters. */
  private posAt(y: number, at: number): Pos & { short?: boolean } {
    for (;;) {
      const columns = this.columns(y);
      if (at < columns.length || !this.wrapped(y + 1)) {
        return { x: columns[Math.min(at, columns.length - 1)] ?? 0, y, short: at >= columns.length };
      }
      at -= columns.length;
      y++;
    }
  }

  /** The start of the character the cell is of. */
  private lead({ x, y }: Pos): Pos {
    return { x: x > 0 && this.cell(x, y)?.getWidth() === 0 ? x - 1 : x, y };
  }

  /** The column of the row's last character that a person sees, or of its last if the line goes on. */
  private end(y: number): number {
    const row = this.row(y);
    if (row.end === undefined) {
      let i = row.columns.length - 1;
      if (!this.wrapped(y + 1)) while (i >= 0 && !this.char({ x: row.columns[i]!, y }).trim()) i--;
      row.end = row.columns[i] ?? 0;
    }
    return row.end;
  }

  private char({ x, y }: Pos): string {
    return this.row(y).chars[x] ?? " ";
  }

  private next(p: Pos): Pos {
    const x = p.x + (this.row(p.y).widths[p.x] ?? 1);
    if (x <= this.end(p.y)) return { x, y: p.y };
    return p.y + 1 < this.term.buffer.active.length ? { x: 0, y: p.y + 1 } : p;
  }

  private prev(p: Pos): Pos {
    if (p.x > 0) return this.lead({ x: Math.min(p.x - 1, this.end(p.y)), y: p.y });
    return p.y > 0 ? { x: this.end(p.y - 1), y: p.y - 1 } : p;
  }

  /** 0 for a blank, 1 for one of the separators, 2 for the rest of a word; `big`: only blanks end one. */
  private kind(p: Pos, big: boolean): number {
    const char = this.char(p);
    return !char.trim() ? 0 : !big && SEPARATORS.includes(char) ? 1 : 2;
  }

  /** On to the last place from `p` of the same word. */
  private through(p: Pos, step: "next" | "prev", big: boolean): Pos {
    const kind = this.kind(p, big);
    for (;;) {
      const to = this[step](p);
      // A word ends with its line, but not where the line only wraps.
      if ((to.x === p.x && to.y === p.y) || (to.y !== p.y && !this.wrapped(Math.max(p.y, to.y))) || this.kind(to, big) !== kind) return p;
      p = to;
    }
  }

  /** On by `step`, over what is blank. */
  private past(p: Pos, step: "next" | "prev"): Pos {
    while (!this.kind(p, true)) {
      const to = this[step](p);
      if (to.x === p.x && to.y === p.y) break;
      p = to;
    }
    return p;
  }

  private word(p: Pos, big: boolean): Pos {
    if (this.kind(p, big)) p = this.through(p, "next", big);
    return this.past(this.next(p), "next");
  }

  private wordEnd(p: Pos, big: boolean): Pos {
    p = this.past(this.next(p), "next");
    return this.kind(p, big) ? this.through(p, "next", big) : p;
  }

  private back(p: Pos, big: boolean): Pos {
    p = this.past(this.prev(p), "prev");
    return this.kind(p, big) ? this.through(p, "prev", big) : p;
  }

  private blankless(y: number): Pos {
    let p = { x: 0, y };
    while (!this.kind(p, true) && p.x < this.end(p.y)) p = this.next(p);
    return p;
  }

  /** The whole line that begins on row `y`, as it was before it wrapped. */
  private textOf(y: number): string {
    const buffer = this.term.buffer.active;
    let text = "";
    for (let row = y; ; row++) {
      const more = this.wrapped(row + 1);
      const part = buffer.getLine(row)?.translateToString(!more, 0, this.term.cols) ?? "";
      if (!more) return text + part;
      text += this.padded(row) ? part.slice(0, -1) : part;
    }
  }

  /** Where in that line's characters each find of `needle` begins. */
  private offsets(y: number, text: string, needle: string): number[] {
    // Which character each code unit of the text is of.
    const of: number[] = [];
    for (let row = y, at = 0; of.length < text.length; row++) {
      for (const x of this.columns(row)) {
        for (let i = this.char({ x, y: row }).length; i; i--) of.push(at);
        at++;
      }
      if (!this.wrapped(row + 1)) break;
    }
    const hits: number[] = [];
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) hits.push(of[i]!);
    return hits;
  }

  /** After a new size, which also ends xterm.js's selection. */
  resized(): void {
    this.rows.clear();
    this.sync();
  }
}

const clamp = (n: number, least: number, most: number) => Math.max(least, Math.min(n, most));

/** In small letters, each as long as it was. */
function lower(text: string): string {
  const low = text.toLowerCase();
  if (low.length === text.length) return low;
  return Array.from(text, (char) => (char.toLowerCase().length === char.length ? char.toLowerCase() : char)).join("");
}
