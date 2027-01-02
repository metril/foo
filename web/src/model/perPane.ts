// A signal for each pane asked about, so that what reads one is not told of the
// others.
import { type ReadonlySignal, type Signal, signal } from "@preact/signals";

export class PerPane<T> {
  private readonly each = new Map<number, { held: Signal<T>; read: boolean }>();

  /** `of` is what there is of a pane now. */
  constructor(private readonly of: (pane: number) => T) {}

  get(pane: number): ReadonlySignal<T> {
    let one = this.each.get(pane);
    if (!one) {
      const made = { read: false } as { held: Signal<T>; read: boolean };
      made.held = signal(this.of(pane), { watched: () => (made.read = true), unwatched: () => (made.read = false) });
      this.each.set(pane, (one = made));
    }
    return one.held;
  }

  /** Call in a batch. Only `changed` differs, if that is told. */
  update(changed?: number): void {
    for (const pane of changed === undefined ? this.each.keys() : [changed]) {
      const one = this.each.get(pane);
      if (one) one.held.value = this.of(pane);
    }
  }

  /**
   * Drops the panes that are gone. One still read stays, to be told if it is
   * back. What reads a dropped one without subscribing is never told again.
   */
  prune(known: (pane: number) => boolean): void {
    for (const [pane, one] of this.each) if (!one.read && !known(pane)) this.each.delete(pane);
  }
}
