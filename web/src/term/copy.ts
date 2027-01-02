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

interface Pos {
  x: number;
  y: number;
}
/**
 * A place that output and a new width leave on its text: the marked first row of
 * a wrapped line, and the characters into it. On the alternate screen, which
 * has no history, the place on it.
 */
type Place = Pos | { mark: IMarker; at: number };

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
        if (!this.state) return;
        this.parsed = this.undrawn = true;
        queueMicrotask(() => (this.parsed = false));
        this.sync();
      }),
      // xterm.js may bring its scrollbar up to date only as it draws.
      term.onRender(() => {
        if (!this.state) return;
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
    const { cursorX, cursorY, baseY, viewportY, type } = this.term.buffer.active;
    // Scrolled back by the mouse, what is on screen stays there.
    const y = Math.max(viewportY, Math.min(baseY + cursorY, viewportY + this.term.rows - 1));
    const p = this.lead({ x: Math.min(cursorX, this.term.cols - 1), y });
    this.state = { lines: false, goal: p.x, x: p.x, y: y - viewportY, alternate: type === "alternate" };
    this.state.cursor = this.hold(p);
    (this.term.element?.querySelector(".xterm-screen") ?? this.el).append(this.cursor);
    this.host.changed(true);
    this.said.value = "Copy mode";
    this.sync();
  }

  leave(): void {
    if (!this.state) return;
    this.halt();
    // The keyboard does not go with the search field.
    if (this.search.peek() && document.activeElement?.matches(".copy-search")) this.term.focus();
    this.release(this.state.cursor);
    this.drop();
    this.state = undefined;
    this.cursor.remove();
    this.term.clearSelection();
    this.scrollTo(this.term.buffer.active.baseY);
    this.host.changed(false);
    batch(() => {
      this.place.value = this.search.value = undefined;
      this.said.value = "";
    });
  }

  /** The screen was reset, and what was read is gone with it. */
  lost(): void {
    const state = this.state;
    if (!state) return;
    this.release(state.cursor);
    this.drop();
    state.cursor = undefined;
    state.y = 0;
  }

  dispose(): void {
    this.leave();
    this.stops.forEach((stop) => stop());
  }

  /** A page up or down, the cursor keeping its row. */
  page(way: 1 | -1, half = false): void {
    const { rows } = this.term;
    const by = way * Math.max(1, half ? Math.floor(rows / 2) : rows - 2);
    const { viewportY, baseY, length } = this.term.buffer.active;
    const p = this.at();
    const y = clamp(p.y + by, 0, length - 1);
    this.move(this.column(y), clamp(viewportY + by, 0, baseY), false);
  }

  /** One of the mode's keys. Any other does nothing. */
  key(event: Key, refused: () => void): void {
    const state = this.state;
    if (!state) return;
    this.halt();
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
        return this.along(this.word(this.at()));
      case "b":
        return this.along(this.back(this.at()));
      case "e":
        return this.along(this.wordEnd(this.at()));
      case "0":
      case "Home":
      case "C-a":
        return this.along({ x: 0, y: this.first(this.at().y) });
      case "^":
        return this.along(this.blankless(this.first(this.at().y)));
      case "$":
      case "End":
      case "C-e": {
        const y = this.lastRow(this.at().y);
        this.along({ x: this.end(y), y });
        state.goal = Infinity;
        return;
      }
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
        return this.along(this.column(0));
      case "G":
        return this.along(this.column(this.term.buffer.active.length - 1));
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
      const marks = [y, start].map((row) => {
        const { baseY, cursorY } = this.term.buffer.active;
        return this.term.registerMarker(row - baseY - cursorY);
      });
      yield;
      [y, start] = marks.map((mark) => Math.max(mark.line, 0)) as [number, number];
      marks.forEach((mark) => mark.dispose());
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
    if ("mark" in place) return place.mark.line < 0 ? { x: 0, y: 0 } : this.posAt(place.mark.line, place.at);
    const { length } = this.term.buffer.active;
    return this.lead({ x: Math.min(place.x, this.term.cols - 1), y: Math.min(place.y, length - 1) });
  }

  private hold(p: Pos): Place {
    const { type, baseY, cursorY } = this.term.buffer.active;
    if (type === "alternate") return p;
    const first = this.first(p.y);
    return { mark: this.term.registerMarker(first - baseY - cursorY), at: this.offset(p) };
  }

  private release(place: Place | undefined): void {
    if (place && "mark" in place) place.mark.dispose();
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
    if (!state) return;
    const { type } = this.term.buffer.active;
    if (state.alternate !== (type === "alternate")) {
      // The program changed screens: the same place on the other.
      this.release(state.cursor);
      this.drop();
      state.alternate = type === "alternate";
      const y = Math.min(this.term.buffer.active.viewportY + state.y, this.term.buffer.active.length - 1);
      state.cursor = this.hold(this.lead({ x: Math.min(state.x, this.term.cols - 1), y }));
    }
    if (!state.cursor || ("mark" in state.cursor && state.cursor.mark.line < 0)) state.cursor = this.hold({ x: 0, y: 0 });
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
    if (!state) return;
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
    const line = this.term.buffer.active.getLine(y);
    const most = this.term.cols - (this.padded(y) ? 1 : 0);
    const columns: number[] = [];
    const cell = this.term.buffer.active.getNullCell();
    for (let x = 0; x < most; x++) if (line?.getCell(x, cell)?.getWidth()) columns.push(x);
    return columns;
  }

  private offset({ x, y }: Pos): number {
    let at = 0;
    for (let row = this.first(y); row < y; row++) at += this.columns(row).length;
    return at + this.columns(y).filter((column) => column < x).length;
  }

  private posAt(y: number, at: number): Pos {
    for (;;) {
      const columns = this.columns(y);
      if (at < columns.length || !this.wrapped(y + 1)) return { x: columns[Math.min(at, columns.length - 1)] ?? 0, y };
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
    const columns = this.columns(y);
    if (!this.wrapped(y + 1)) {
      while (columns.length && !this.char({ x: columns.at(-1)!, y }).trim()) columns.pop();
    }
    return columns.at(-1) ?? 0;
  }

  private char({ x, y }: Pos): string {
    return this.cell(x, y)?.getChars() || " ";
  }

  private next(p: Pos): Pos {
    const x = p.x + (this.cell(p.x, p.y)?.getWidth() || 1);
    if (x <= this.end(p.y)) return { x, y: p.y };
    return p.y + 1 < this.term.buffer.active.length ? { x: 0, y: p.y + 1 } : p;
  }

  private prev(p: Pos): Pos {
    if (p.x > 0) return this.lead({ x: Math.min(p.x - 1, this.end(p.y)), y: p.y });
    return p.y > 0 ? { x: this.end(p.y - 1), y: p.y - 1 } : p;
  }

  /** 0 for a blank, 1 for one of the separators, 2 for the rest of a word. */
  private kind(p: Pos): number {
    const char = this.char(p);
    return !char.trim() ? 0 : SEPARATORS.includes(char) ? 1 : 2;
  }

  /** The place after `p` of the same word. */
  private within(p: Pos, step: "next" | "prev"): Pos | undefined {
    const to = this[step](p);
    if (to.x === p.x && to.y === p.y) return;
    // A word ends with its line, but not where the line only wraps.
    if (to.y !== p.y && !this.wrapped(Math.max(p.y, to.y))) return;
    return this.kind(to) === this.kind(p) ? to : undefined;
  }

  /** On by `step`, over what is blank. */
  private past(p: Pos, step: "next" | "prev"): Pos {
    while (!this.kind(p)) {
      const to = this[step](p);
      if (to.x === p.x && to.y === p.y) break;
      p = to;
    }
    return p;
  }

  private word(p: Pos): Pos {
    if (this.kind(p)) for (let to; (to = this.within(p, "next")); ) p = to;
    return this.past(this.next(p), "next");
  }

  private wordEnd(p: Pos): Pos {
    p = this.past(this.next(p), "next");
    for (let to; this.kind(p) && (to = this.within(p, "next")); ) p = to;
    return p;
  }

  private back(p: Pos): Pos {
    p = this.past(this.prev(p), "prev");
    for (let to; this.kind(p) && (to = this.within(p, "prev")); ) p = to;
    return p;
  }

  private blankless(y: number): Pos {
    let p = { x: 0, y };
    while (!this.kind(p) && p.x < this.end(p.y)) p = this.next(p);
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
