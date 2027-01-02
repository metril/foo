// The context menu of the list and of a pane.
import { useLayoutEffect, useRef, useState } from "preact/hooks";

const MARGIN = 8;

export type MenuItem = { label: string; hint?: string; checked?: boolean } & ({ run(): void; items?: never } | { items: MenuItem[]; run?: never });

interface Open {
  x: number;
  y: number;
  items: MenuItem[];
  /** What had the focus, which gets it back. */
  from: Element | null;
}

/** `opener` goes on what the menu belongs to; `menu` is rendered anywhere. */
export function useMenu() {
  const [open, setOpen] = useState<Open>();
  const close = () => {
    (open?.from as HTMLElement | null)?.focus();
    setOpen(undefined);
  };
  const opener = (items: (at: Element) => MenuItem[]) => {
    const show = (event: Event & { clientX?: number; clientY?: number }) => {
      event.preventDefault();
      const box = (event.target as Element).getBoundingClientRect();
      // From the keyboard there is no pointer to open at.
      const x = event.clientX || box.left + 8;
      const y = event.clientY || box.bottom;
      setOpen({ x, y, items: items(event.target as Element), from: document.activeElement });
    };
    return {
      onContextMenu: show,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) show(event);
      },
    };
  };
  const menu = open && <Menu {...open} close={close} />;
  return { opener, menu };
}

export function Menu({ x, y, items, close }: Omit<Open, "from"> & { close(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  /** The one opened within the menu. */
  const [inner, setInner] = useState<string>();
  const within = items.find((item) => item.label === inner)?.items;
  useLayoutEffect(() => {
    const menu = ref.current!;
    // Opened near an edge, it moves to stay inside the window.
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(x, innerWidth - box.width - MARGIN))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, innerHeight - box.height - MARGIN))}px`;
    menu.querySelector("button")!.focus();
  }, [inner]);
  useLayoutEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!ref.current!.contains(event.target as Node)) close();
    };
    addEventListener("pointerdown", outside, true);
    return () => removeEventListener("pointerdown", outside, true);
  }, []);

  const key = (event: KeyboardEvent) => {
    const buttons = [...ref.current!.querySelectorAll("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
    if (to !== undefined) buttons.at(to % buttons.length)!.focus();
    else if (within && (event.key === "ArrowLeft" || event.key === "Escape")) setInner(undefined);
    else if (event.key === "ArrowRight") within || (document.activeElement as HTMLElement).getAttribute("aria-haspopup") && (document.activeElement as HTMLElement).click();
    else if (event.key === "Escape" || event.key === "Tab") close();
    else return;
    event.preventDefault();
  };
  return (
    <div class="menu" role="menu" aria-label={inner ?? "Menu"} ref={ref} style={{ left: `${x}px`, top: `${y}px` }} onKeyDown={key}>
      {(within ?? items).map((item) => (
        <button
          key={item.label}
          role={item.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked}
          aria-haspopup={item.items ? "menu" : undefined}
          onClick={() => {
            if (item.items) return setInner(item.label);
            close();
            item.run!();
          }}
        >
          {item.label}
          {item.checked && <kbd>✓</kbd>}
          {item.hint && <kbd>{item.hint}</kbd>}
          {item.items && <kbd>›</kbd>}
        </button>
      ))}
    </div>
  );
}
