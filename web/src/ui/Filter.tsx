// The filter of a list on a side: a round button at its foot that opens into a
// field in the same place. It is not remembered.
import { useLayoutEffect, useRef } from "preact/hooks";
import { closeFilter, commands, shown, ui } from "../commands.ts";
import { Icon } from "./icons.tsx";

/** `found`: the keys of what the words found, the best first. */
export function Filter({ found }: { found?: ReadonlySet<string> }) {
  const open = ui.filter.value;
  return (
    <div class="foot">
      {open ? (
        <Field query={open.query} found={found} />
      ) : (
        <button
          class="icon round"
          aria-label={commands.filter.label}
          title={`${commands.filter.label} (${shown("filter")})`}
          // The keyboard stays where it is, to be gone back to.
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => commands.filter.run()}
        >
          <Icon name="filter" />
        </button>
      )}
    </div>
  );
}

const rows = () => [...document.querySelectorAll<HTMLElement>(".sidebar .rows .row[data-key]")];

function Field({ query, found }: { query: string; found?: ReadonlySet<string> }) {
  const ref = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current!.focus();
    // Clicking away while it is empty closes it.
    const away = (event: PointerEvent) => {
      if (!ref.current!.value && !box.current!.contains(event.target as Node)) closeFilter(false);
    };
    addEventListener("pointerdown", away, true);
    return () => removeEventListener("pointerdown", away, true);
  }, []);
  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") closeFilter(true);
    else if (event.key === "ArrowDown") rows()[0]?.focus();
    else if (event.key === "Enter") {
      const shown = new Map(rows().map((row) => [row.dataset.key!, row]));
      const best = [...(found ?? [])].find((key) => shown.has(key));
      if (best) shown.get(best)!.click();
    }
    else return;
    event.preventDefault();
  };
  return (
    <div class="filter" ref={box}>
      <button class="icon" aria-label="Close the filter" title="Close the filter (Esc)" onClick={() => closeFilter(true)}>
        <Icon name="filter" />
      </button>
      <input
        ref={ref}
        aria-label={commands.filter.label}
        placeholder="Filter"
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        value={query}
        onKeyDown={keydown}
        onInput={(event) => {
          const open = ui.filter.peek();
          if (open) ui.filter.value = { ...open, query: event.currentTarget.value };
        }}
      />
      <button class="icon clear" aria-label="Clear the filter" title="Clear the filter" onClick={() => closeFilter(true)}>
        <Icon name="close" />
      </button>
    </div>
  );
}
