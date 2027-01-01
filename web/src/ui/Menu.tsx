// The context menu of a session row and of a host block.
import { useLayoutEffect, useRef, useState } from "preact/hooks";

const MARGIN = 8;

export interface MenuItem {
  label: string;
  run(): void;
}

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
  const opener = (items: () => MenuItem[]) => {
    const show = (event: Event & { clientX?: number; clientY?: number }) => {
      event.preventDefault();
      const box = (event.target as Element).getBoundingClientRect();
      // From the keyboard there is no pointer to open at.
      const x = event.clientX || box.left + 8;
      const y = event.clientY || box.bottom;
      setOpen({ x, y, items: items(), from: document.activeElement });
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

function Menu({ x, y, items, close }: Open & { close(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Opened near an edge, it moves to stay inside the window.
    const menu = ref.current!;
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(x, innerWidth - box.width - MARGIN))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, innerHeight - box.height - MARGIN))}px`;
    menu.querySelector("button")!.focus();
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
    else if (event.key === "Escape" || event.key === "Tab") close();
    else return;
    event.preventDefault();
  };
  return (
    <div class="menu" role="menu" ref={ref} style={{ left: `${x}px`, top: `${y}px` }} onKeyDown={key}>
      {items.map((item) => (
        <button
          role="menuitem"
          onClick={() => {
            close();
            item.run();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
