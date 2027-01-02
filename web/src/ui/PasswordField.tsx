// The password field at the prompt: a real form, so that a password manager
// offers there. The value lives in the input alone.
import type { Signal } from "@preact/signals";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { PaneStream } from "../pane.ts";
import { NO_FIELD, placement, type SecretPrompt } from "../secret.ts";

interface Props {
  prompt: SecretPrompt;
  pane: PaneStream;
  /** user@host, which password managers save and match. */
  who: string;
  moves: Signal<number>;
  /** The terminal's element. */
  anchor: RefObject<HTMLElement | null>;
}

export function PasswordField(props: Props) {
  const label = `Password for ${props.who}`;
  const open = props.prompt.open.value;
  return (
    <>
      {/* Read out when the field appears without the keyboard. */}
      <p class="sr" aria-live="polite">{open && !props.prompt.takes ? `${label} is asked for` : ""}</p>
      {open && <Field {...props} label={label} />}
    </>
  );
}

function Field({ prompt, pane, who, moves, anchor, label }: Props & { label: string }) {
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const note = prompt.note.value;
  // Read so that the field follows the cursor.
  const moved = moves.value;

  const place = () => {
    const field = form.current!;
    const card = field.parentElement!;
    const screen = anchor.current?.getBoundingClientRect();
    if (!screen) return;
    const box = card.getBoundingClientRect();
    const { x, y, height } = pane.cursor();
    const left = screen.left - box.left - card.clientLeft;
    const top = screen.top - box.top - card.clientTop;
    // Scrolled or cut off, the cursor's line is taken for the nearest edge.
    const line = { x: left + x, y: top + Math.max(0, Math.min(y, screen.height - height)), height };
    const at = placement(line, { width: card.clientWidth, height: card.clientHeight }, { width: field.offsetWidth, height: field.offsetHeight });
    field.style.left = `${at.left}px`;
    field.style.top = `${at.top}px`;
  };
  useLayoutEffect(place, [moved, note]);

  useLayoutEffect(() => {
    const value = input.current!;
    const field = form.current!;
    const focused = () => field.contains(document.activeElement);
    prompt.field = {
      focused,
      // On the page's body, nothing else has the keyboard.
      held: () => focused() || document.activeElement === document.body,
      filled: () => value.value !== "",
      clear: () => void (value.value = ""),
    };
    if (prompt.takes) value.focus();
    const resized = new ResizeObserver(place);
    resized.observe(field.parentElement!);
    return () => {
      value.value = "";
      prompt.field = NO_FIELD;
      resized.disconnect();
    };
  }, []);

  const submit = (event: Event) => {
    event.preventDefault();
    const value = input.current!.value;
    input.current!.value = "";
    void prompt.submit(value);
  };
  const key = (event: KeyboardEvent) => {
    // A Return still held from before the field is no answer.
    if (event.key === "Enter" && event.repeat) return event.preventDefault();
    const control = event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
    // In either case, as Caps Lock leaves them.
    const letter = control ? event.key.toLowerCase() : "";
    if (event.key === "Escape" && !event.isComposing) prompt.cancel();
    else if (letter === "c") prompt.interrupt("\x03");
    else if (letter === "d") prompt.interrupt("\x04");
    else return;
    event.preventDefault();
    input.current!.value = "";
  };

  return (
    // A `dialog` form: a submit that skips the handler goes nowhere.
    <form class="ask" method="dialog" ref={form} onSubmit={submit} onKeyDown={key}>
      <div class="who">
        <label for={`secret-password-${pane.pane}`}>Password for</label>
        <input id={`secret-username-${pane.pane}`} name="username" autocomplete="username" aria-label="User name" value={who} readOnly tabIndex={-1} />
      </div>
      <input ref={input} id={`secret-password-${pane.pane}`} name="password" type="password" autocomplete="current-password" aria-label={label} />
      {/* Return needs a button to press in a form with two fields. */}
      <button type="submit" hidden />
      {prompt.open.value === "unchecked" && <p class="warn">Foo can't check this prompt. What you enter goes to the program in front.</p>}
      <p class="warn" role="status">{note}</p>
    </form>
  );
}
