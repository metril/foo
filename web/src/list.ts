// Where the list of sessions is and how it is folded, kept for this browser.
import { signal } from "@preact/signals";

export type Side = "left" | "right" | "top" | "bottom";
export const SIDES: readonly Side[] = ["left", "right", "top", "bottom"];
export const WIDTH = { min: 200, max: 480, start: 284 };
const SAVED = "foo.list";

export interface Prefs {
  side: Side;
  width: number;
  hidden: boolean;
  /** The host shows only what needs you. */
  folded: boolean;
  /** The idle sessions of a long list are shown. */
  idle: boolean;
}

const START: Prefs = { side: "left", width: WIDTH.start, hidden: false, folded: false, idle: false };

export const prefs = signal<Prefs>(START);
/** A hidden list is shown while the keyboard is in it. */
export const peek = signal(false);

export const widthWithin = (width: number) => Math.round(Math.max(WIDTH.min, Math.min(WIDTH.max, width)));

function read(): Partial<Prefs> {
  try {
    return Object(JSON.parse(localStorage.getItem(SAVED) ?? "{}"));
  } catch {
    // Spoilt, or refused: it starts afresh.
    return {};
  }
}

export function loadPrefs(): void {
  const saved = read();
  peek.value = false;
  prefs.value = {
    side: SIDES.find((side) => side === saved.side) ?? START.side,
    width: widthWithin(Number(saved.width) || START.width),
    hidden: saved.hidden === true,
    folded: saved.folded === true,
    idle: saved.idle === true,
  };
}

/** `save` false while a drag is still going. */
export function setPrefs(part: Partial<Prefs>, save = true): void {
  prefs.value = { ...prefs.peek(), ...part };
  if (!save) return;
  try {
    // Only what changed, so that another page's changes stay.
    localStorage.setItem(SAVED, JSON.stringify({ ...read(), ...part }));
  } catch {
    // Only remembering it is lost.
  }
}
