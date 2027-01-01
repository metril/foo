// Everything Foo needs from a terminal, so that the rest can be tested without one.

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
  /** The cursor's place in the element, in pixels. */
  cursor(): { x: number; y: number; height: number };
  /** The visible rows, for tests. */
  text(): string;
  dispose(): void;
}

export type CreateView = (el: HTMLElement, on: { input(bytes: Uint8Array): void; resize(): void }) => TerminalView;
