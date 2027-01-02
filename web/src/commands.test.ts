// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { afterPrefix, type CommandId, commands, keysOf, shortcut, shown } from "./commands.ts";

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
const ids = Object.keys(commands) as CommandId[];
/** Whether the page runs as an installed app. */
const installed = (is: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: is && query.includes("standalone") }));
beforeEach(() => void installed(true));

it("leaves the browser its own window and tab keys until the page is an installed app", () => {
  installed(false);
  for (const code of ["KeyN", "KeyT", "KeyW"]) {
    expect(shortcut(key({ code, ctrlKey: true, shiftKey: true }), false)).toBeUndefined();
    expect(shortcut(key({ code, metaKey: true }), true)).toBeUndefined();
  }
  expect([keysOf("closePane", false), keysOf("newTab", true)]).toEqual([["Ctrl+B x", "Shift+Alt+W"], ["⌃B c", "⌥⇧T"]]);
  // The others are the page's in a tab too.
  expect(shortcut(key({ code: "KeyD", ctrlKey: true, shiftKey: true }), false)).toBe("splitRight");
  installed(true);
  expect(keysOf("closePane", false)).toEqual(["Ctrl+B x", "Shift+Alt+W", "Ctrl+Shift+W"]);
});

/** The designs' keys, as `event.code` and modifiers, on a Mac and elsewhere. */
const DIRECT: [CommandId, KeyboardEventInit, KeyboardEventInit][] = [
  ["splitRight", { code: "KeyD", metaKey: true }, { code: "KeyD", ctrlKey: true, shiftKey: true }],
  ["splitDown", { code: "KeyD", metaKey: true, shiftKey: true }, { code: "KeyE", ctrlKey: true, shiftKey: true }],
  ["newSession", { code: "KeyN", metaKey: true }, { code: "KeyN", ctrlKey: true, shiftKey: true }],
  ["newTab", { code: "KeyT", metaKey: true }, { code: "KeyT", ctrlKey: true, shiftKey: true }],
  ["closePane", { code: "KeyW", metaKey: true }, { code: "KeyW", ctrlKey: true, shiftKey: true }],
];

it.each([true, false])("reads the direct shortcuts by event.code, on a Mac: %s", (mac) => {
  for (const [id, onMac, elsewhere] of DIRECT) {
    // Whatever the layout makes of the key.
    expect([id, shortcut(key({ ...(mac ? onMac : elsewhere), key: "ñ" }), mac)]).toEqual([id, id]);
    expect(shortcut(key(mac ? elsewhere : onMac), mac)).not.toBe(id);
  }
  for (const [code, id] of [["KeyN", "newSession"], ["KeyT", "newTab"], ["KeyW", "closePane"], ["KeyS", "toList"], ["KeyP", "password"]] as const) {
    expect(shortcut(key({ code, shiftKey: true, altKey: true }), mac)).toBe(id);
  }
  // ⌥⌘ arrows are a Mac's alone: elsewhere programs get the chord.
  const arrow = mac ? { metaKey: true, altKey: true } : { ctrlKey: true, altKey: true, shiftKey: true };
  expect(shortcut(key({ code: "ArrowLeft", ...arrow }), mac)).toBe(mac ? "left" : undefined);
  // What programs and copying have.
  for (const init of [{ code: "KeyC", ctrlKey: true, shiftKey: true }, { code: "KeyB", ctrlKey: true }, { code: "KeyD", ctrlKey: true }, { code: "KeyD" }]) {
    expect(shortcut(key(init), mac)).toBeUndefined();
  }
});

it.each([true, false])("gives no two commands one shortcut, on a Mac: %s", (mac) => {
  const all = ids.flatMap((id) => keysOf(id, mac));
  expect(new Set(all).size).toBe(all.length);
});

it("shows a command's shortcut for the platform", () => {
  expect([shown("splitRight", true), shown("splitRight", false), shown("splitDown", true), shown("splitDown", false)]).toEqual([
    "⌘D", "Ctrl+Shift+D", "⇧⌘D", "Ctrl+Shift+E",
  ]);
  expect([shown("nextPane", false), shown("nextPane", true), shown("movePane", false)]).toEqual(["Ctrl+B o", "⌃B o", ""]);
  expect(keysOf("resizeLeft", false)).toEqual(["Ctrl+B Ctrl+←"]);
});

it("reads the keys after the prefix by event.key, as tmux does", () => {
  const after = (k: string, more: KeyboardEventInit = {}, mac = false) => afterPrefix(key({ key: k, ...more }), mac);
  const tmux: Record<string, CommandId> = {
    "%": "splitRight", '"': "splitDown", o: "nextPane", ";": "lastPane", x: "closePane", z: "zoom", "{": "swapPrev", "}": "swapNext",
    "!": "toTab", c: "newTab", n: "nextTab", p: "prevTab", l: "lastTab", ",": "renameTab", "&": "closeTab", "(": "prevSession",
    ")": "nextSession", L: "lastSession", $: "renameSession", d: "takeOut", s: "pickSession", w: "picker", "]": "paste", "[": "copyMode", PageUp: "copyPage", "?": "keys", ">": "menu", 0: "tab0", 9: "tab9",
  };
  for (const [k, id] of Object.entries(tmux)) expect([k, after(k, { shiftKey: true })]).toEqual([k, id]);
  expect([after("ArrowLeft"), after("ArrowUp", { ctrlKey: true }), after("ArrowDown", { altKey: true })]).toEqual(["left", "resizeUp", "resizeDownMore"]);
  // Not yet offered, and what is no key of tmux's.
  for (const k of ["q", "Escape", "Enter"]) expect(after(k)).toBeUndefined();
  expect([after("x", { ctrlKey: true }), after("x", { metaKey: true }), after("x", { altKey: true }), after("ArrowLeft", { shiftKey: true })]).toEqual([
    undefined, undefined, undefined, undefined,
  ]);
  // tmux's M-n, and a Mac's Option, which makes another character of the N.
  expect([after("n", { altKey: true }), after("˜", { altKey: true, code: "KeyN" }, true), after("Dead", { altKey: true, code: "KeyN" }, true)]).toEqual([
    "nextNeeds", "nextNeeds", "nextNeeds",
  ]);
  expect([after("n"), after("n", { altKey: true, ctrlKey: true }), after("~", { altKey: true, code: "KeyN" })]).toEqual(["nextTab", "nextTab", "nextNeeds"]);
  // AltGr, and a Mac's Option, make characters of their own.
  expect([after("{", { ctrlKey: true, altKey: true }), after("{", { altKey: true }, true)]).toEqual(["swapPrev", "swapPrev"]);
  // On a German layout `%` is Shift+5 and `"` Shift+2.
  expect([after("%", { code: "Digit5", shiftKey: true }), after('"', { code: "Digit2", shiftKey: true })]).toEqual(["splitRight", "splitDown"]);
});

it("finds with the prefix's keys and Shift+Alt everywhere, and with ⌘ on a Mac, taking no Ctrl chord from a program", () => {
  const press = (code: string, more: KeyboardEventInit, mac: boolean) => shortcut(key({ code, ...more }), mac);
  const both = { shiftKey: true, altKey: true };
  for (const mac of [false, true]) {
    expect(["KeyK", "KeyF", "KeyA", "KeyU"].map((code) => press(code, both, mac))).toEqual(["picker", "filter", "activity", "nextNeeds"]);
    expect(["KeyK", "KeyF", "Period", "KeyN", "KeyP"].map((code) => press(code, { ctrlKey: true }, mac))).toEqual(Array(5).fill(undefined));
  }
  expect([press("KeyK", { metaKey: true }, true), press("Period", { metaKey: true }, true)]).toEqual(["picker", "activity"]);
  expect([press("KeyF", { metaKey: true, altKey: true }, true), press("KeyN", { metaKey: true, altKey: true }, true)]).toEqual(["filter", "nextNeeds"]);
  expect(press("KeyK", { metaKey: true }, false)).toBeUndefined();
});
