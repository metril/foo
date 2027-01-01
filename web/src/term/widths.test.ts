import { readFileSync } from "node:fs";
import headless from "@xterm/headless";
import { expect, it } from "vitest";
import { useServerWidths } from "./widths.ts";

/** Written from the server's engine by its own tests (foo-vt/tests/widths.rs). */
const vectors = JSON.parse(readFileSync(new URL("../../../proto/vectors/widths.json", import.meta.url), "utf8")) as {
  zero: [number, number][];
  wide: [number, number][];
  clusters: { text: number[]; off: number; on: number }[];
};

function terminal() {
  const term = new headless.Terminal({ cols: 80, rows: 4, allowProposedApi: true });
  const widths = useServerWidths(term);
  const write = (data: string) => new Promise<void>((done) => term.write(data, done));
  /** The cells `text` takes at the start of a line. */
  const cells = async (text: string) => {
    await write(`\r\x1b[K${text}`);
    return term.buffer.active.cursorX;
  };
  return { widths, write, cells };
}

it("gives every character as many cells as the server does", () => {
  const { widths } = terminal();
  const within = (ranges: [number, number][], c: number) => ranges.some(([from, to]) => c >= from && c <= to);
  const wrong: string[] = [];
  for (let c = 32; c <= 0x10ffff; c++) {
    if ((c >= 127 && c < 160) || (c >= 0xd800 && c < 0xe000)) continue;
    const server = within(vectors.wide, c) ? 2 : within(vectors.zero, c) ? 0 : 1;
    const page = widths.provider.wcwidth(c);
    if (page !== server && wrong.length < 20) wrong.push(`${c.toString(16)}: ${page}, not ${server}`);
  }
  expect(wrong).toEqual([]);
});

// VS15 narrows a character already drawn, which xterm.js cannot take back.
const NARROWED = "9989,65038";

it("joins characters as the server does, by mode 2027", async () => {
  const { write, cells } = terminal();
  for (const { text, off, on } of vectors.clusters) {
    const string = String.fromCodePoint(...text);
    await write("\x1b[?2027l");
    expect([text, await cells(string)]).toEqual([text, off]);
    await write("\x1b[?2027h");
    expect([text, await cells(string)]).toEqual([text, String(text) === NARROWED ? off : on]);
  }
});

it("leaves mode 2027 on a reset, from the program or the page", async () => {
  const { widths, write, cells } = terminal();
  const flag = "\u{1F1E9}\u{1F1EA}";
  await write("\x1b[?2004;2027h");
  expect(await cells(flag)).toBe(2);
  await write("\x1bc");
  expect(await cells(flag)).toBe(4);
  await write("\x1b[?2027h");
  widths.reset();
  expect(await cells(flag)).toBe(4);
});
