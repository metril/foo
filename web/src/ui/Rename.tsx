// A name, changed in place: Return keeps it, Escape or going elsewhere leaves
// it, and an empty one goes back to the automatic name.
import { useLayoutEffect, useRef, useState } from "preact/hooks";

/** The server keeps this many bytes of a name, as UTF-8. */
const MOST = 256;

/** As much of `name` as is kept, of whole characters. */
export function kept(name: string): string {
  const bytes = new TextEncoder();
  let size = 0;
  let end = 0;
  for (const char of name) {
    if ((size += bytes.encode(char).length) > MOST) break;
    end += char.length;
  }
  return name.slice(0, end);
}

interface Props {
  value: string;
  label: string;
  /** `name` if it is to be changed; `byKey` if the keyboard is still here to give away. */
  done(name: string | undefined, byKey: boolean): void;
}

export function Rename({ value: now, label, done }: Props) {
  // What it was when the typing began: a program that renames meanwhile changes nothing.
  const [value] = useState(now);
  const ref = useRef<HTMLInputElement>(null);
  const over = useRef(false);
  useLayoutEffect(() => {
    ref.current!.focus();
    ref.current!.select();
  }, []);
  // The input from the event: one that is being removed blurs after its ref is gone.
  const end = (input: HTMLInputElement, keep: boolean, byKey: boolean) => {
    if (over.current) return;
    over.current = true;
    const name = kept(input.value.trim()).trimEnd();
    // Unchanged, an automatic name does not become a typed one.
    done(keep && name !== value ? name : undefined, byKey);
  };
  return (
    <input
      ref={ref}
      class="rename"
      aria-label={label}
      defaultValue={value}
      onInput={(event) => {
        // The field shows what will be kept. Cut while composing, the input
        // method loses its place.
        const input = event.currentTarget;
        if (!(event as InputEvent).isComposing && kept(input.value) !== input.value) input.value = kept(input.value);
      }}
      onCompositionEnd={(event) => (event.currentTarget.value = kept(event.currentTarget.value))}
      onBlur={(event) => {
        const input = event.currentTarget;
        // A list in a new order moves the field, and gives the keyboard back.
        queueMicrotask(() => (input.isConnected && document.activeElement === input) || end(input, false, false));
      }}
      onKeyDown={(event) => {
        // Safari says of the key that ends a composition only that it was 229.
        if (event.isComposing || event.keyCode === 229 || (event.key !== "Enter" && event.key !== "Escape")) return;
        event.preventDefault();
        end(event.currentTarget, event.key === "Enter", true);
      }}
    />
  );
}
