// @vitest-environment happy-dom
// The real xterm.js, as far as it goes without a screen.
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { Attached_Mode } from "../gen/foo_pb.ts";
import { PaneStream } from "../pane.ts";
import { connection } from "../testing.ts";
import { createView, openLink } from "./xterm.ts";

const text = new TextDecoder();
let views: ReturnType<typeof createView>[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.dispose());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function view() {
  const el = document.body.appendChild(document.createElement("div"));
  const sent: string[] = [];
  const reports: [boolean, string | undefined][] = [];
  let focus = (_: boolean, __?: Uint8Array) => {};
  const pointed: string[] = [];
  const calls = { printed: 0, moved: 0 };
  const made = createView(el, {
    printed: () => calls.printed++,
    moved: () => calls.moved++,
    input: (bytes) => sent.push(text.decode(bytes)),
    report: (bytes) => pointed.push(text.decode(bytes)),
    resize: () => {},
    focus: (focused, report) => {
      reports.push([focused, report && text.decode(report)]);
      focus(focused, report);
    },
  });
  views.push(made);
  const write = (data: string) => made.write(new TextEncoder().encode(data));
  const textarea = el.querySelector("textarea")!;
  return { view: made, el, textarea, calls, sent, pointed, reports, write, onFocus: (f: typeof focus) => (focus = f) };
}

it("disposes the WebGL addon that could not start", () => {
  // The terminal lists an addon before it starts it: one kept is kept for good.
  const dispose = vi.spyOn(WebglAddon.prototype, "dispose");
  view();
  expect(dispose).toHaveBeenCalled();
});

it("sends no report of its own while it reads output or a restore", async () => {
  const { view: terminal, sent, write } = view();
  await write("\x1b[?1004h");
  await terminal.restore(new TextEncoder().encode("\x1b[?1004h\x1b]4;1;?;2;#ff0000\x07\x1b]10;#010203;?\x07"));
  await write("\x1b[?1004l\x1b[?1004h");
  expect(sent).toEqual([]);
});

it("says when output was processed and the size changed, and whether it has the keyboard", async () => {
  const { view: terminal, textarea, calls, write } = view();
  await write("Password: ");
  await vi.waitFor(() => expect(calls.printed).toBeGreaterThan(0));
  terminal.setSize(30, 5);
  expect(calls.moved).toBeGreaterThan(0);
  expect(terminal.hasKeyboard()).toBe(false);
  textarea.focus();
  expect(terminal.hasKeyboard()).toBe(true);
});

it("reports a real focus and blur, if the program asked", async () => {
  const { textarea, sent, reports, write } = view();
  textarea.focus();
  textarea.blur();
  await write("\x1b[?1004h");
  textarea.focus();
  textarea.blur();
  expect(reports).toEqual([
    [true, undefined],
    [false, undefined],
    [true, "\x1b[I"],
    [false, "\x1b[O"],
  ]);
  // Only through `focus`, which knows whether this page is the one in use.
  expect(sent).toEqual([]);
});

it("keeps what it makes of the mouse apart from what was typed", () => {
  let term!: Terminal & { _core: { coreService: { triggerBinaryEvent(data: string): void } } };
  const open = Terminal.prototype.open;
  vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: typeof term, el) {
    term = this;
    open.call(this, el);
  });
  const { sent, pointed } = view();
  // Reports of the mouse by their own form, in each encoding.
  term.input("\x1b[<35;3;4M", true);
  term.input("\x1b[<0;30;4m", true);
  term._core.coreService.triggerBinaryEvent("\x1b[M !!");
  term.input("ls", true);
  term.input("\x1b[A", true);
  // The same bytes as an arrow key, made of the wheel or of an Alt click.
  for (const type of ["wheel", "mouseup", "-xterm-gesturechange"]) {
    vi.stubGlobal("event", { type });
    term.input("\x1bOA", true);
  }
  // A paste is the person's, by whatever button.
  vi.stubGlobal("event", { type: "paste" });
  term.input("x", true);
  vi.unstubAllGlobals();
  expect(sent).toEqual(["ls", "\x1b[A", "x"]);
  expect(pointed).toEqual(["\x1b[<35;3;4M", "\x1b[<0;30;4m", "\x1b[M !!", "\x1bOA", "\x1bOA", "\x1bOA"]);
});

function paste(textarea: Element, clipboard: string): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => clipboard } });
  textarea.dispatchEvent(event);
  return event;
}

it("takes pasted text for what it is, even if it looks like a report", async () => {
  const { textarea, sent } = view();
  expect(paste(textarea, "\x1b[I").defaultPrevented).toBe(true);
  expect(sent).toEqual(["[I"]);
});

it("pastes no control character but tab and the ends of lines", async () => {
  const { textarea, sent, write } = view();
  await write("\x1b[?2004h");
  paste(textarea, "a\x1b[201~b\u009b201~c\u0080\u009f\td é\ne\x03\x1c\x00\x08\x0b\x0c\x0e\x1f\x7f\r\nf");
  expect(sent).toEqual(["\x1b[200~a[201~b201~c\td é\re\rf\x1b[201~"]);
});

it("still sends Esc when it is typed", () => {
  const { textarea, sent } = view();
  textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
  expect(sent).toEqual(["\x1b"]);
});

it("a program's focus reports reach the server once, from the page in use only", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const { view: terminal, textarea, sent, write, onFocus } = view();
  const stream = new PaneStream(1, terminal);
  onFocus((focused, report) => stream.focused(focused, report));
  const server = connection({ attached: (a, id) => stream.attached(a, id), output: (_, b) => stream.output(b) });
  stream.attach(server.client);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  // Another client's size: it is the one in use.
  server.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 0n, cols: 7, rows: 3 } });
  server.output(1, "\x1b[?1004hx");
  await vi.waitFor(() => expect(terminal.text()).toContain("x"));
  await write("");
  expect(server.sent).toHaveLength(1);
  expect(sent).toEqual([]);

  textarea.focus();
  expect(server.sent.slice(1).map((m) => ("input" in m ? m.input : m.body.case))).toEqual(["focus", "\x1b[I"]);
  stream.away();
  textarea.blur();
  expect(server.sent).toHaveLength(3);
  stream.dispose();
  views = [];
  vi.unstubAllGlobals();
});

/** A terminal on a pane of `server`, attached and holding the keyboard, as a shown session is. */
async function mount(report: string[]) {
  const made = view();
  const stream = new PaneStream(1, made.view);
  made.onFocus((focused, bytes) => stream.focused(focused, bytes));
  const server = connection({
    attached: (a, id) => stream.attached(a, id),
    output: (_, b) => stream.output(b),
    snapshot: (_, b) => stream.snapshot(b),
  });
  made.view.focus();
  stream.attach(server.client);
  await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
  const inputs = () => server.sent.flatMap((m) => ("input" in m ? [m.input] : []));
  const attached = (mode: Attached_Mode, cols: number, rows: number) =>
    server.say({ case: "attached", value: { pane: 1, mode, startSeq: 0n, cols, rows } });
  /** The server's answer: a screen to restore, at our size unless told. */
  const restore = async (screen: string, size = server.all("attach")[0]!) => {
    attached(Attached_Mode.SCREEN_TEXT, size.cols, size.rows);
    server.snapshot(1, screen);
    server.snapshot(1, "");
    await vi.waitFor(() => expect(stream.state.value).toBe("live"));
    report.push(...inputs());
  };
  return { ...made, stream, server, inputs, restore };
}

function focusedWindow(has = true) {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.spyOn(document, "hasFocus").mockReturnValue(has);
}

it("tells a program that the focus is back when its session is shown again, or the page reloaded", async () => {
  focusedWindow();
  const first: string[] = [];
  const shown = await mount(first);
  await shown.restore("\x1b[?1004hx");
  expect(first).toEqual(["\x1b[I"]);
  shown.textarea.blur();
  expect(shown.inputs()).toEqual(["\x1b[I", "\x1b[O"]);
  shown.stream.dispose();
  views = [];

  const again: string[] = [];
  await (await mount(again)).restore("\x1b[?1004hx");
  expect(again).toEqual(["\x1b[I"]);
});

it("does not tell it twice when the focus moves before the screen is there", async () => {
  focusedWindow();
  const sent: string[] = [];
  const shown = await mount(sent);
  await shown.restore("\x1b[?1004h");
  // The connection drops, and the pane is asked for again with its screen in place.
  shown.stream.offline();
  const next = connection({ attached: (a, id) => shown.stream.attached(a, id) });
  shown.stream.attach(next.client);
  await vi.waitFor(() => expect(next.all("attach")).toHaveLength(1));
  shown.textarea.blur();
  shown.textarea.focus();
  const { cols, rows } = next.all("attach")[0]!;
  next.say({ case: "attached", value: { pane: 1, mode: Attached_Mode.REPLAY, startSeq: 0n, cols, rows } });
  await shown.view.write(new Uint8Array());
  expect(next.sent.flatMap((m) => ("input" in m ? [m.input] : []))).toEqual(["\x1b[O", "\x1b[I"]);
});

it.each([
  ["the window is elsewhere", false, "\x1b[?1004h", undefined, false],
  ["another client's size applies", true, "\x1b[?1004h", { cols: 7, rows: 3 }, false],
  ["the keyboard is elsewhere", true, "\x1b[?1004h", undefined, true],
  ["the program did not ask", true, "x", undefined, false],
])("says nothing of the focus when %s", async (_, window, screen, size, away) => {
  focusedWindow(window);
  const sent: string[] = [];
  const shown = await mount(sent);
  if (away) shown.textarea.blur();
  await shown.restore(screen, size as never);
  expect(sent).toEqual([]);
});

it("reset and restore bring the theme's colours back", async () => {
  // The colours are xterm.js's own business, so the test looks inside.
  let term: Terminal | undefined;
  const open = Terminal.prototype.open;
  vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el: HTMLElement) {
    term = this;
    open.call(this, el);
  });
  const { view: terminal, write } = view();
  type Inside = { _core: { _themeService: { colors: { ansi: { css: string }[]; background: { css: string } } } } };
  const colors = () => {
    const { ansi, background } = (term as unknown as Inside)._core._themeService.colors;
    return [ansi[1]!.css, background.css];
  };
  const theirs = colors();
  const set = "\x1b]4;1;#123456\x07\x1b]11;#654321\x07";
  await write(set);
  expect(colors()).not.toEqual(theirs);
  terminal.reset();
  expect(colors()).toEqual(theirs);
  await write(set);
  await terminal.restore(new Uint8Array());
  expect(colors()).toEqual(theirs);
});

it("opens a program's link only for web addresses, with the modifier key, unattached to this page", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const click = (keys: MouseEventInit) => new MouseEvent("click", keys);
  openLink(click({}), "https://example.com/");
  openLink(click({ ctrlKey: true }), "file:///etc/passwd");
  openLink(click({ ctrlKey: true }), "javascript:alert(1)");
  expect(open).not.toHaveBeenCalled();
  openLink(click({ ctrlKey: true }), "https://example.com/a");
  openLink(click({ metaKey: true }), "HTTP://example.com/b");
  expect(open.mock.calls).toEqual([
    ["https://example.com/a", "_blank", "noopener,noreferrer"],
    ["HTTP://example.com/b", "_blank", "noopener,noreferrer"],
  ]);
});

/** An input method's events, as a browser that is behind delivers them: before any timer. */
function ime(textarea: HTMLTextAreaElement) {
  const key = (keyCode: number, name = "Process") =>
    textarea.dispatchEvent(Object.defineProperty(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }), "keyCode", { value: keyCode }));
  const composed = (type: string, data: string) =>
    textarea.dispatchEvent(Object.defineProperty(new CompositionEvent(type, { bubbles: true }), "data", { value: data }));
  const compose = (word: string) => {
    key(229);
    composed("compositionstart", "");
    textarea.value += word;
    composed("compositionupdate", word);
    composed("compositionend", word);
  };
  return { key, compose };
}

it("sends each composed word once when only some of the timers ran before the next", () => {
  const { textarea, sent } = view();
  const { compose } = ime(textarea);
  const due: (() => void)[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => due.push(run)) as unknown as typeof setTimeout);
  compose("日本");
  // The first, which looks for what a key left without composing, and no more.
  due.shift()!();
  compose("語");
  while (due.length) due.shift()!();
  expect(sent.join("")).toBe("日本語");
});

it("loses no composed word to a key that follows at once, nor what the word's commit brings", async () => {
  const { textarea, sent } = view();
  const { key, compose } = ime(textarea);
  const timers = () => new Promise((done) => setTimeout(done));
  compose("日本");
  key(13, "Enter");
  await timers();
  compose("語");
  // A mark that the commit of the word adds, after its end.
  textarea.value += "。";
  await timers();
  expect(sent.join("")).toBe("日本\r語。");
});
