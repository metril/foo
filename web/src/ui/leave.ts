// When the keyboard has left a part of the page, as by Tab or to a terminal.
// A press inside it moves the keyboard about, in some browsers by way of
// nothing at all, and is no leaving.
import { useRef } from "preact/hooks";

export function useLeave(root: { readonly current: Element | null }, gone: (from: Element) => void) {
  const down = useRef(false);
  return {
    /** For the part's pointerdown. */
    pressed(): void {
      down.current = true;
      const up = () => {
        down.current = false;
        removeEventListener("pointerup", up, true);
        removeEventListener("pointercancel", up, true);
        removeEventListener("pointerdown", elsewhere, true);
        removeEventListener("blur", unheard);
      };
      // A release can go unreported, as when the window is left during a press.
      // What left meanwhile is then seen to.
      const unheard = () => {
        up();
        if (root.current && !root.current.contains(document.activeElement)) gone(root.current);
      };
      const elsewhere = (event: Event) => {
        if (!root.current?.contains(event.target as Node)) unheard();
      };
      addEventListener("pointerup", up, true);
      addEventListener("pointercancel", up, true);
      addEventListener("pointerdown", elsewhere, true);
      // The window's own, which an element's blur does not reach.
      addEventListener("blur", unheard);
    },
    onFocusOut(event: FocusEvent): void {
      const from = event.target as Element;
      const to = event.relatedTarget as Node | null;
      if (down.current || (to && root.current?.contains(to))) return;
      // Once the keyboard is where it is going, or back after a row moved.
      queueMicrotask(() => {
        if (root.current && !root.current.contains(document.activeElement)) gone(from);
      });
    },
  };
}
