// Everything Foo needs from a terminal, so that the rest can be tested without one.

import type { CopyMode } from "./copy.ts";

export interface TerminalSize {
  cols: number;
  rows: number;
  widthPx: number;
  heightPx: number;
}

export interface TerminalView {
  /** What fits. */
  size(): TerminalSize;
  setSize(cols: number, rows: number): void;
  /** Resolves once processed. */
  write(bytes: Uint8Array): Promise<void>;
  /** Writes onto a reset terminal. */
  restore(bytes: Uint8Array): Promise<void>;
  reset(): void;
  focus(): void;
  /** As a paste by the browser: cleaned, and bracketed if the program asks. */
  paste(text: string): void;
  /** Off screen it gives up what it draws with, and takes it again on screen. */
  onScreen?(on: boolean): void;
  /** The ground of the focused pane, or of the others. */
  ground?(focused: boolean): void;
  /** Whether the keyboard is in the terminal. */
  hasKeyboard(): boolean;
  /** Whether the program is on the alternate screen. */
  alternate(): boolean;
  /** Reading back by keyboard. While it is on, nothing typed or pointed reaches the program. */
  copy?: CopyMode;
  /** What to tell the program now, if it asked about the focus and the keyboard is here. */
  focusReport(): Uint8Array | undefined;
  /** The cursor's place in the element, in pixels. */
  cursor(): { x: number; y: number; height: number };
  /** The visible rows, for tests. */
  text(): string;
  dispose(): void;
}

export interface ViewEvents {
  /** Typed or pasted by a person; never something the terminal says on its own. */
  input(bytes: Uint8Array): void;
  /** What the terminal makes of the mouse, for a program that follows it. */
  report(bytes: Uint8Array): void;
  resize(): void;
  /** Output was processed. */
  printed(): void;
  /** The cursor may be somewhere else on screen. */
  moved(): void;
  /** The terminal gained or lost the focus; `report` if the program asked to hear. */
  focus(focused: boolean, report?: Uint8Array): void;
}

export type CreateView = (el: HTMLElement, on: ViewEvents) => TerminalView;
