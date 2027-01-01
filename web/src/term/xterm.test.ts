// @vitest-environment happy-dom
// The real xterm.js, as far as it goes without a screen.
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
  const made = createView(el, {
    input: (bytes) => sent.push(text.decode(bytes)),
    resize: () => {},
    focus: (focused, report) => {
      reports.push([focused, report && text.decode(report)]);
      focus(focused, report);
    },
  });
  views.push(made);
  const write = (data: string) => made.write(new TextEncoder().encode(data));
  const textarea = el.querySelector("textarea")!;
  return { view: made, el, textarea, sent, reports, write, onFocus: (f: typeof focus) => (focus = f) };
}

it("sends no report of its own while it reads output or a restore", async () => {
  const { view: terminal, sent, write } = view();
  await write("\x1b[?1004h");
  await terminal.restore(new TextEncoder().encode("\x1b[?1004h\x1b]4;1;?;2;#ff0000\x07\x1b]10;#010203;?\x07"));
  await write("\x1b[?1004l\x1b[?1004h");
  expect(sent).toEqual([]);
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

it("takes pasted text for what it is, even if it looks like a report", async () => {
  const { textarea, sent } = view();
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "\x1b[I" } });
  textarea.dispatchEvent(paste);
  expect(sent).toEqual(["\x1b[I"]);
});

it("a program's focus reports reach the server once, from the page in use only", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const { view: terminal, textarea, sent, write, onFocus } = view();
  const stream = new PaneStream(1, terminal);
  onFocus((focused, report) => stream.focused(focused, report));
  const server = connection({ attached: (a) => stream.attached(a), output: (_, b) => stream.output(b) });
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
