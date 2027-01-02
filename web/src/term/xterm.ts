// The terminal view on xterm.js: WebGL where it works, the server's widths for
// emoji, and no answers of its own.
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { CopyMode } from "./copy.ts";
import { swallowQueries } from "./queries.ts";
import { FOCUS_IN, FOCUS_OUT, isMouse, isReport } from "./reports.ts";
import type { CreateView, TerminalView } from "./view.ts";
import { useServerWidths } from "./widths.ts";

const FONT_SIZE = 12.5;
const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Cells are measured from the font, so it is there first. */
export async function loadFont(): Promise<void> {
  await document.fonts.load(`${FONT_SIZE}px ${css("--mono")}`).catch(() => {});
}

/** Links from programs: web addresses only, and never by a plain click. */
export function openLink(event: MouseEvent, uri: string): void {
  if ((event.ctrlKey || event.metaKey) && /^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
}

/**
 * The page's one way to the clipboard; without https, the browser's own copying,
 * which WebKit does only of text selected in the field with the keyboard.
 */
function clip(text: string, field: HTMLTextAreaElement): Promise<void> {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  field.value = text;
  field.select();
  const done = document.execCommand("copy");
  field.value = "";
  return done ? Promise.resolve() : Promise.reject(new Error("refused"));
}

export const createView: CreateView = (el, on) => {
  const light = matchMedia("(prefers-color-scheme: light)");
  let ground = "--term";
  /** In copy mode the program's cursor is not shown, as tmux shows only its own. */
  let reading = false;
  const colors = () => ({
    theme: {
      background: css(ground),
      foreground: css("--term-text"),
      cursor: reading ? "#00000000" : css("--term-text"),
      cursorAccent: reading ? css("--term-text") : undefined,
      selectionBackground: css("--term-select"),
    },
    // The palette is made for a dark ground.
    minimumContrastRatio: light.matches ? 4.5 : 1,
  });
  const term = new Terminal({
    allowProposedApi: true,
    fontFamily: css("--mono"),
    fontSize: FONT_SIZE,
    lineHeight: 1.25,
    scrollback: 10_000,
    linkHandler: { activate: (event, uri) => openLink(event, uri) },
    ...colors(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const widths = useServerWidths(term);
  swallowQueries(term.parser);
  term.open(el);
  let webgl: WebglAddon | undefined;
  /** Draws with WebGL, or gives its context back. */
  const draw = (on: boolean) => {
    if (on === !!webgl) return;
    if (on) {
      let addon: WebglAddon | undefined;
      try {
        addon = new WebglAddon();
        // xterm.js then draws with elements, until the next time on screen.
        addon.onContextLoss(() => {
          addon!.dispose();
          if (webgl === addon) webgl = undefined;
        });
        term.loadAddon((webgl = addon));
      } catch {
        // No WebGL, or no context to be had: elements. The terminal listed the
        // addon before it started it, and would keep it.
        addon?.dispose();
        webgl = undefined;
      }
      return;
    }
    const canvases = [...el.querySelectorAll<HTMLCanvasElement>(".xterm-screen canvas")];
    webgl!.dispose();
    webgl = undefined;
    // A disposed canvas keeps its context until it is collected, and a page has
    // only some sixteen.
    for (const canvas of canvases) canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  };
  draw(true);

  // ⌘C is the browser's; elsewhere Ctrl+C must reach the program.
  term.attachCustomKeyEventHandler((event) => {
    if (!(event.ctrlKey && event.shiftKey && event.code === "KeyC")) return true;
    event.preventDefault();
    if (event.type === "keydown" && term.hasSelection()) void clip(term.getSelection(), term.textarea!).catch(() => {});
    return false;
  });

  // Composed text is sent as its composition ends. xterm.js reads it from the
  // textarea a timer later, and a busy page hears more typing before that: it
  // then sends a word twice, or not at all. Taken out of the textarea here,
  // after xterm.js has heard the end, there is nothing left for it to send, but
  // what is typed on after it.
  el.addEventListener("compositionend", ({ data }) => {
    const textarea = term.textarea!;
    const at = textarea.value.lastIndexOf(data);
    // Not there: xterm.js has sent it already, for a key that ended it.
    if (!data || at < 0) return;
    textarea.value = textarea.value.slice(0, at) + textarea.value.slice(at + data.length);
    if (!copy.on) term.input(data);
  });

  const encoder = new TextEncoder();
  // Not while reading back, where xterm.js would also jump to the end for it.
  const paste = (text: string) => void (copy.on || term.paste(text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")));
  // Pastes are taken over, without control characters but tab and the ends of
  // lines: xterm.js brackets the text as it is, and one could end the paste
  // early or act on the terminal. Nor can it then look like a report. Dropped
  // text xterm.js does not take.
  el.addEventListener(
    "paste",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      paste(event.clipboardData?.getData("text/plain") ?? "");
    },
    true,
  );
  // Whether a pointer event is being handled: the wheel and an Alt click make
  // arrow keys, which only this tells from typed ones.
  const pointing = () => /^(wheel|mouse|pointer|touch)|gesture/.test(window.event?.type ?? "");
  const copy = new CopyMode(term, el, {
    clip: (text) => clip(text, term.textarea!),
    changed: (on) => {
      reading = on;
      // No input method composes while the keys are the page's.
      term.textarea!.readOnly = on;
      recolor();
    },
  });
  term.onData((data) => {
    if (isReport(data) || copy.on) return;
    const bytes = encoder.encode(data);
    if (isMouse(data) || pointing()) on.report(bytes);
    else on.input(bytes);
  });
  // xterm.js's own focus reports are dropped above, as it also makes them while
  // reading output; these are made when the focus really moves.
  const focus = (focused: boolean) => () => {
    const report = term.modes.sendFocusMode ? encoder.encode(focused ? FOCUS_IN : FOCUS_OUT) : undefined;
    on.focus(focused, report);
  };
  term.textarea!.addEventListener("focus", focus(true));
  term.textarea!.addEventListener("blur", focus(false));
  term.onBinary((data) => void (copy.on || on.report(Uint8Array.from(data, (c) => c.charCodeAt(0)))));

  term.onWriteParsed(() => on.printed());
  term.onScroll(() => on.moved());
  term.onResize(() => on.moved());

  const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
  const cell = () => ({ width: screen.clientWidth / term.cols, height: screen.clientHeight / term.rows });
  const size: TerminalView["size"] = () => {
    const { cols, rows } = fit.proposeDimensions() ?? term;
    const { width, height } = cell();
    return { cols, rows, widthPx: Math.round(cols * width), heightPx: Math.round(rows * height) };
  };
  const first = size();
  term.resize(first.cols, first.rows);

  const observer = new ResizeObserver(() => on.resize());
  observer.observe(el);
  function recolor() {
    Object.assign(term.options, colors());
  }
  light.addEventListener("change", recolor);

  const hasKeyboard = () => document.activeElement === term.textarea;
  const write = (bytes: Uint8Array) => new Promise<void>((done) => term.write(bytes, done));
  /** Also what programs changed: the mode for clusters, and the colours. */
  const reset = () => {
    copy.lost();
    term.reset();
    widths.reset();
    recolor();
  };
  return {
    size,
    setSize: (cols, rows) => {
      term.resize(cols, rows);
      copy.resized();
    },
    copy,
    write,
    restore: (bytes) => {
      copy.restoring();
      reset();
      return write(bytes).then(() => copy.restored());
    },
    reset,
    focus: () => term.focus(),
    paste,
    onScreen: draw,
    ground: (focused) => {
      const next = focused ? "--term" : "--card";
      if (next === ground) return;
      ground = next;
      recolor();
    },
    hasKeyboard,
    alternate: () => term.buffer.active.type === "alternate",
    focusReport: () => {
      const here = document.hasFocus() && hasKeyboard();
      return here && term.modes.sendFocusMode ? encoder.encode(FOCUS_IN) : undefined;
    },
    cursor: () => {
      const { width, height } = cell();
      const { cursorX, cursorY, baseY, viewportY } = term.buffer.active;
      return { x: cursorX * width, y: (baseY + cursorY - viewportY) * height, height };
    },
    text: () => {
      const buffer = term.buffer.active;
      return Array.from({ length: term.rows }, (_, y) => buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "").join("\n");
    },
    dispose: () => {
      copy.dispose();
      draw(false);
      observer.disconnect();
      light.removeEventListener("change", recolor);
      term.dispose();
    },
  };
};
