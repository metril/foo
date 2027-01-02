// @vitest-environment happy-dom
// Copy mode on the real xterm.js: its buffer, markers, reflow and selection.
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyMode, type Key } from "./copy.ts";

const terms: Terminal[] = [];
afterEach(() => {
  terms.splice(0).forEach((term) => term.dispose());
  document.body.replaceChildren();
});

async function made(text = "", { cols = 20, rows = 5, scrollback = 100, refuse = false } = {}) {
  const el = document.body.appendChild(document.createElement("div"));
  const term = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  term.open(el);
  // With no size on screen the viewport cannot scroll: the buffer does it alone.
  (term as unknown as { _core: { _viewport?: unknown } })._core._viewport = undefined;
  const clipped: string[] = [];
  let refused = 0;
  const copy = new CopyMode(term, el, {
    clip: async (text) => {
      if (refuse) throw new Error("no");
      clipped.push(text);
    },
    changed: () => {},
  });
  const write = (data: string) => new Promise<void>((done) => term.write(data, done));
  await write(text);
  const press = (...keys: (string | Partial<Key>)[]) => {
    for (const k of keys) {
      const key = typeof k === "string" ? { key: k } : k;
      copy.key({ key: "", code: "", ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...key }, () => refused++);
    }
  };
  /** The rows on screen. */
  const screen = () =>
    Array.from({ length: term.rows }, (_, y) => term.buffer.active.getLine(term.buffer.active.viewportY + y)?.translateToString(true) ?? "");
  /** The text from the cursor to the end of its row, which is where it is. */
  const here = () => {
    const cursor = term.element!.querySelector<HTMLElement>(".copy-cursor")!;
    const x = Math.round((parseFloat(cursor.style.left) / 100) * term.cols);
    const y = Math.round((parseFloat(cursor.style.top) / 100) * term.rows);
    return term.buffer.active.getLine(term.buffer.active.viewportY + y)!.translateToString(true, x);
  };
  const tick = () => new Promise<void>((done) => setTimeout(done));
  const yank = async () => {
    press("Enter");
    await tick();
    return clipped.at(-1);
  };
  return { term, copy, write, press, screen, here, yank, clipped, refused: () => refused };
}

const ctrl = (key: string, code = "") => ({ key, code, ctrlKey: true });
const alt = (code: string) => ({ key: "∑", code, altKey: true });
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\r\n");

describe("moving", () => {
  it("by cell and line, with arrows, vi's letters and emacs' Ctrl", async () => {
    const t = await made("abc\r\ndef\r\nghi");
    t.copy.enter();
    t.press("g", "0");
    expect(t.here()).toBe("abc");
    t.press("l", "ArrowRight");
    expect(t.here()).toBe("c");
    t.press("h", "ArrowLeft", "j");
    expect(t.here()).toBe("def");
    t.press("ArrowDown", "k");
    expect(t.here()).toBe("def");
    t.press("ArrowUp", ctrl("n"), ctrl("n"), ctrl("p"));
    expect(t.here()).toBe("def");
    // Past the end of a line is the next one, and back.
    t.press("l", "l", "l");
    expect(t.here()).toBe("ghi");
    t.press("h");
    expect(t.here()).toBe("f");
  });

  it("keeps the column through a shorter line", async () => {
    const t = await made("abcdef\r\nx\r\nghijkl");
    t.copy.enter();
    t.press("g", "0", "l", "l", "j");
    expect(t.here()).toBe("x");
    t.press("j");
    expect(t.here()).toBe("ijkl");
    t.press("g", "0", "$", "j", "j");
    expect(t.here()).toBe("l");
  });

  it("keeps $'s column, not the end, as it goes up and down", async () => {
    const t = await made("abc\r\nx\r\nghijkl");
    t.copy.enter();
    t.press("g", "$", "j", "j");
    expect(t.here()).toBe("ijkl");
  });

  it("goes with g to the first column, and with G to the end", async () => {
    const t = await made("first line\r\nmiddle\r\nthe last line", { rows: 3 });
    t.copy.enter();
    t.press("k", "0", "l", "l", "g", " ", "G");
    expect(t.here()).toBe("e");
    expect(await t.yank()).toBe("first line\nmiddle\nthe last line");
  });

  it("keeps to tmux's row where a page cannot scroll all of it", async () => {
    // [presses from the top, key, line it goes to]: the view two lines from an end.
    for (const [to, key, line] of [
      [["g", "J", "J", "L"], "PageUp", "line 1"],
      [["g", "J", "J", "L"], ctrl("u"), "line 4"],
      [["g", "J", "J", "H"], "PageUp", "line 0"],
      [["G", "K", "K", "H"], "PageDown", "line 48"],
      [["G", "K", "K", "H", "j", "j"], ctrl("d"), "line 47"],
    ] as const) {
      const t = await made(lines(50), { rows: 10 });
      t.copy.enter();
      t.press(...to, "0", key);
      expect(t.here()).toBe(line);
    }
  });

  it("by word, as tmux separates them", async () => {
    const t = await made("one two.three  (4)\r\nfive");
    t.copy.enter();
    t.press("g", "0", "w");
    expect(t.here()).toBe("two.three  (4)");
    t.press("w");
    expect(t.here()).toBe(".three  (4)");
    t.press("w", "w");
    expect(t.here()).toBe("(4)");
    t.press("w", "w", "w");
    expect(t.here()).toBe("five");
    t.press("b");
    expect(t.here()).toBe(")");
    t.press("b", "b", "b");
    expect(t.here()).toBe("three  (4)");
    t.press("0", "e");
    expect(t.here()).toBe("e two.three  (4)");
    t.press("e");
    expect(t.here()).toBe("o.three  (4)");
  });

  it("to the ends of a line that wrapped", async () => {
    const t = await made("  start of a line that is long enough to wrap\r\nafter", { rows: 6 });
    t.copy.enter();
    t.press("g", "j", "0");
    expect(t.here()).toBe("  start of a line th");
    t.press("$");
    expect(t.here()).toBe("p");
    t.press("^");
    expect(t.here()).toBe("start of a line th");
    t.press(ctrl("e"));
    expect(t.here()).toBe("p");
    t.press(ctrl("a"));
    expect(t.here()).toBe("  start of a line th");
    t.press("End");
    expect(t.here()).toBe("p");
    t.press("Home");
    expect(t.here()).toBe("  start of a line th");
  });

  it("by page and half page, and to both ends of the history", async () => {
    const t = await made(lines(50), { rows: 10 });
    t.copy.enter();
    expect(t.copy.place.value).toEqual({ at: 0, of: 40 });
    t.press("PageUp");
    expect(t.copy.place.value?.at).toBe(8);
    expect(t.screen()[9]).toBe("line 41");
    t.press(ctrl("u"));
    expect(t.copy.place.value?.at).toBe(13);
    t.press(ctrl("d"), "PageDown");
    expect(t.copy.place.value?.at).toBe(0);
    t.press(alt("KeyV"), ctrl("v"), alt("KeyV"), ctrl("f"));
    expect(t.copy.place.value?.at).toBe(0);
    t.press("g");
    expect([t.copy.place.value?.at, t.screen()[0]]).toEqual([40, "line 0"]);
    // At the top a page goes no further.
    t.press("PageUp");
    expect(t.copy.place.value?.at).toBe(40);
    t.press("G");
    expect(t.copy.place.value?.at).toBe(0);
    t.press("k", "k");
    expect(t.copy.place.value?.at).toBe(0);
    for (let i = 0; i < 10; i++) t.press("k");
    expect(t.copy.place.value?.at).toBe(3);
  });

  it("over wide characters and emoji whole", async () => {
    const t = await made("a漢字🙂b");
    t.copy.enter();
    t.press("0", "l");
    expect(t.here()).toBe("漢字🙂b");
    t.press("l", "l");
    expect(t.here()).toBe("🙂b");
    t.press("h");
    expect(t.here()).toBe("字🙂b");
    t.press("v", "l");
    expect(await t.yank()).toBe("字🙂");
  });
});

describe("copying", () => {
  it("takes from where Space or v was to the cursor, both ways", async () => {
    for (const start of [" ", "v"]) {
      const t = await made("alpha beta");
      t.copy.enter();
      t.press("0", "w", start, "e");
      expect(await t.yank()).toBe("beta");
      expect(t.copy.on).toBe(false);
    }
    const t = await made("alpha beta");
    t.copy.enter();
    t.press("h", ctrl(" ", "Space"), "0", "y");
    await new Promise((done) => setTimeout(done));
    expect(t.clipped).toEqual(["alpha beta"]);
  });

  it("joins wrapped lines, and drops the blanks at the ends", async () => {
    const t = await made("a line that is long enough to wrap\r\nshort", { rows: 6 });
    t.copy.enter();
    t.press("g", "0", " ", "j", "j", "$");
    expect(await t.yank()).toBe("a line that is long enough to wrap\nshort");
  });

  it("takes whole lines with V, all of a wrapped one", async () => {
    const t = await made("first\r\na line that is long enough to wrap\r\nlast", { rows: 6 });
    t.copy.enter();
    t.press("g", "j", "j", "l", "l", "V");
    expect(await t.yank()).toBe("a line that is long enough to wrap");
    t.copy.enter();
    t.press("g", "j", "V", "g");
    expect(await t.yank()).toBe("first\na line that is long enough to wrap");
  });

  it("with Ctrl+W and Alt+W too, and Ctrl+Shift+C stays", async () => {
    for (const key of [ctrl("w"), alt("KeyW")]) {
      const t = await made("word");
      t.copy.enter();
      t.press("0", "v", "e", key);
      await new Promise((done) => setTimeout(done));
      expect([t.clipped, t.copy.on]).toEqual([["word"], false]);
    }
    const t = await made("word");
    t.copy.enter();
    t.press("0", "v", "e", { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });
    await new Promise((done) => setTimeout(done));
    expect([t.clipped, t.copy.on]).toEqual([["word"], true]);
  });

  it("leaves the clipboard alone with nothing selected, and stays when refused", async () => {
    const t = await made("word");
    t.copy.enter();
    t.press("Enter");
    expect([t.clipped, t.copy.on]).toEqual([[], false]);
    const no = await made("word", { refuse: true });
    no.copy.enter();
    no.press("0", "v", "e", "y");
    await new Promise((done) => setTimeout(done));
    expect([no.refused(), no.copy.on, no.term.getSelection()]).toEqual([1, true, "word"]);
  });

  it("copies what the mouse selected", async () => {
    const t = await made("alpha beta");
    t.copy.enter();
    t.term.select(6, 0, 4);
    expect(await t.yank()).toBe("beta");
  });
});

describe("more of tmux's keys", () => {
  it("by words that only blanks end, with W B E", async () => {
    const t = await made("a.b (c)  d-e\r\nf");
    t.copy.enter();
    t.press("g", "W");
    expect(t.here()).toBe("(c)  d-e");
    t.press("W", "W");
    expect(t.here()).toBe("f");
    t.press("B", "B");
    expect(t.here()).toBe("(c)  d-e");
    t.press("B", "E");
    expect(t.here()).toBe("b (c)  d-e");
  });

  it("to the top, middle and bottom of the screen with H M L", async () => {
    const t = await made(lines(30), { rows: 9 });
    t.copy.enter();
    t.press("H");
    expect(t.here()).toBe("line 21");
    t.press("M");
    expect(t.here()).toBe("line 25");
    t.press("L");
    expect(t.here()).toBe("line 29");
  });

  it("scrolls by a line with J and K, the cursor keeping its row", async () => {
    const t = await made(lines(30), { rows: 9 });
    t.copy.enter();
    t.press("M", "0", "K", "K");
    expect([t.here(), t.screen()[0], t.copy.place.value?.at]).toEqual(["line 23", "line 19", 2]);
    t.press("J");
    expect([t.here(), t.screen()[0]]).toEqual(["line 24", "line 20"]);
  });

  it("by paragraph with { and }", async () => {
    const t = await made("a\r\nb\r\n\r\n\r\nc\r\nd\r\n\r\ne", { rows: 12 });
    t.copy.enter();
    t.press("{");
    expect([t.here(), t.copy.said.value]).toEqual(["", ""]);
    const at = () => Math.round(parseFloat(t.term.element!.querySelector<HTMLElement>(".copy-cursor")!.style.top) / (100 / 12));
    expect(at()).toBe(6);
    t.press("{");
    expect(at()).toBe(3);
    t.press("{");
    expect(at()).toBe(0);
    t.press("}");
    expect(at()).toBe(2);
    t.press("}");
    expect(at()).toBe(6);
  });

  it("goes with } to the end of the last line once no empty one is left", async () => {
    const t = await made("a\r\n\r\nb\r\nlast line", { rows: 4 });
    t.copy.enter();
    t.press("g", "}", "}");
    expect(t.here()).toBe("e");
  });

  it("goes to the selection's other end with o", async () => {
    const t = await made("alpha beta gamma");
    t.copy.enter();
    t.press("0", "w", "v", "e", "o");
    expect(t.here()).toBe("beta gamma");
    t.press("b");
    expect(await t.yank()).toBe("alpha beta");
  });

  it("copies to the line's end with D, and leaves", async () => {
    const t = await made("a line that is long enough to wrap\r\nlast", { rows: 6 });
    t.copy.enter();
    t.press("g", "w", "D");
    await new Promise((done) => setTimeout(done));
    expect([t.clipped, t.copy.on]).toEqual([["line that is long enough to wrap"], false]);
  });
});

describe("an erased screen", () => {
  /** 30 lines, of which the last ten are on screen, and the cursor 3 rows up from the bottom. */
  const at = async (rows = 10) => {
    const t = await made(lines(30), { rows });
    t.copy.enter();
    t.press("k", "k", "k", "0", "l", "l");
    return t;
  };
  for (const [name, erase] of [
    ["to the end", "\x1b[3A\r\x1b[J"],
    ["from the start", "\x1b[1J"],
    ["whole", "\x1b[H\x1b[2J"],
  ]) {
    it(`${name} leaves the cursor on its row`, async () => {
      const t = await at();
      const place = { ...t.copy.place.value! };
      await t.write(erase!);
      expect(t.copy.place.value).toEqual(place);
      expect(t.term.element!.querySelector<HTMLElement>(".copy-cursor")!.style.top).toBe("60%");
    });

    it(`${name} never stretches the selection to the oldest line`, async () => {
      const t = await at();
      t.press("v", "j");
      await t.write(erase!);
      expect(t.copy.place.value).toEqual({ at: 0, of: 20 });
      expect(t.term.getSelectionPosition()?.start.y).toBe(26);
    });
  }

  it("with its history loses only what was there", async () => {
    const t = await at();
    await t.write("\x1b[3J");
    expect(t.here()).toBe("ne 26");
  });

  it("and a wrapped line whose first row is dropped keep the cursor on its row", async () => {
    const long = `${"a".repeat(20)}${"b".repeat(20)}${"c".repeat(20)}`;
    const t = await made(`${long}\r\n${lines(6)}`, { scrollback: 5 });
    t.copy.enter();
    t.press("g", "j", "j");
    await t.write("\r\nmore\r\nmore");
    expect(t.here().startsWith("c")).toBe(true);
  });
});

describe("after a snapshot in place of the backlog", () => {
  const restore = async (t: Awaited<ReturnType<typeof made>>, text: string) => {
    t.copy.restoring();
    t.copy.lost();
    t.term.reset();
    await t.write(text);
    t.copy.restored();
  };
  const numbers = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}`).join("\r\n");

  it("stays on the same lines, the selection too", async () => {
    const t = await made(numbers(0, 40));
    t.copy.enter();
    t.press("g");
    for (let i = 0; i < 10; i++) t.press("j");
    t.press("l", "l", "v", "j");
    await restore(t, numbers(5, 90));
    expect(t.here()).toBe("ne 11");
    expect(await t.yank()).toBe("ne 10\nlin");
  });

  it("drops the selection whose start is gone", async () => {
    const t = await made(numbers(0, 40));
    t.copy.enter();
    t.press("g", "v");
    for (let i = 0; i < 20; i++) t.press("j");
    await restore(t, numbers(10, 90));
    expect([t.here(), t.term.getSelection()]).toEqual(["line 20", ""]);
  });

  it("goes to the oldest line when its own are gone, or cannot be told apart", async () => {
    for (const [old, now] of [
      [numbers(0, 40), numbers(100, 190)],
      [Array(40).fill("y").join("\r\n"), `first\r\n${Array(40).fill("y").join("\r\n")}`],
    ] as const) {
      const t = await made(old);
      t.copy.enter();
      t.press("k", "k", "k", "k", "k", "k", "k", "k");
      await restore(t, now);
      expect(t.copy.place.value?.at).toBe(t.copy.place.value?.of);
    }
  });

  it("keeps a selection only on the very text it had", async () => {
    const log = (packages: number) =>
      Array.from({ length: packages }, (_, p) => `package ${p}\r\nfetch\r\nunpack\r\nbuild\r\ntest\r\ninstall\r\ndone`).join("\r\n");
    const wrong: unknown[] = [];
    let kept = 0;
    for (const select of ["v", "V"]) {
      for (let up = 0; up < 20; up++) {
        const t = await made(log(8), { scrollback: 200 });
        t.copy.enter();
        for (let i = 0; i < up + 6; i++) t.press("k");
        t.press(select, "j", "j", "j", "j", "l");
        const noted = t.term.getSelection();
        await restore(t, log(9 + (up % 3)));
        const now = t.term.getSelection();
        if (now === noted) kept++;
        else if (now) wrong.push([select, up, noted, now]);
      }
    }
    expect(wrong).toEqual([]);
    expect(kept).toBeGreaterThan(0);
  });

  it("leaves the reader's line on the screen row it had", async () => {
    const t = await made(numbers(0, 40));
    t.copy.enter();
    t.press("g", "J", "J", "J", "J", "J", "j", "j", "j");
    const before = t.screen();
    await restore(t, numbers(0, 60));
    expect(t.screen()).toEqual(before);
    expect(t.here()).toBe(before[3]);
  });

  it("starts at the program's cursor when entered while it is written", async () => {
    const t = await made("old");
    t.copy.restoring();
    t.copy.lost();
    t.term.reset();
    t.copy.enter();
    await t.write(`${numbers(0, 40)}\r\nprompt$ \r\x1b[3C`);
    t.copy.restored();
    expect([t.copy.place.value?.at, t.here()]).toEqual([0, "mpt$ "]);
  });

  it("takes of two the one that stood as far from the end", async () => {
    const block = (name: string) => `${name}\r\none\r\ntwo\r\nthree\r\nfour\r\nfive`;
    const text = `${block("A")}\r\n${numbers(0, 10)}\r\n${block("B")}\r\n${numbers(10, 20)}`;
    const t = await made(text);
    t.copy.enter();
    t.copy.find("three", false);
    await restore(t, `${text}\r\nmore`);
    t.press("k", "k", "k", "0");
    expect(t.here()).toBe("B");
  });
});

describe("leaving", () => {
  it("at Escape only once nothing is selected, at q and Ctrl+C at once", async () => {
    const t = await made("word");
    t.copy.enter();
    t.press("v", "Escape");
    expect([t.copy.on, t.term.hasSelection()]).toEqual([true, false]);
    t.press("Escape");
    expect(t.copy.on).toBe(false);
    for (const key of ["q", ctrl("c")]) {
      t.copy.enter();
      t.press("v", key);
      expect([t.copy.on, t.term.hasSelection(), t.copy.place.value]).toEqual([false, false, undefined]);
    }
  });

  it("goes back to the end", async () => {
    const t = await made(lines(30));
    t.copy.enter();
    t.press("g", "q");
    expect(t.term.buffer.active.viewportY).toBe(t.term.buffer.active.baseY);
  });

  it("does nothing at a key that means nothing", async () => {
    const t = await made("word");
    t.copy.enter();
    t.press("0", "x", "z", "Delete", "Backspace", "Tab", ctrl("z"), alt("KeyX"));
    expect([t.copy.on, t.here(), t.term.hasSelection()]).toEqual([true, "word", false]);
  });

  it("counts a held key that does not move once", async () => {
    const t = await made("word");
    t.copy.enter();
    t.press({ key: "q", repeat: true }, { key: "v", repeat: true });
    expect([t.copy.on, t.term.hasSelection()]).toEqual([true, false]);
    t.press("0", { key: "l", repeat: true });
    expect(t.here()).toBe("ord");
  });
});

describe("what is read does not move", () => {
  const reading = async (t: Awaited<ReturnType<typeof made>>) => {
    t.copy.enter();
    t.press("g", "j", "j", "w");
    return [t.screen(), t.here()] as const;
  };

  it("as output arrives", async () => {
    const t = await made(lines(8));
    const before = await reading(t);
    await t.write(`\r\n${lines(20)}`);
    expect([t.screen(), t.here()]).toEqual(before);
    expect(t.copy.place.value?.of).toBe(23);
  });

  it("and with the cursor on the program's own screen", async () => {
    const t = await made(lines(8));
    t.copy.enter();
    t.press("k", "0");
    const before = t.screen();
    await t.write("\r\nmore\r\nyet more");
    expect([t.screen(), t.here()]).toEqual([before, "line 6"]);
  });

  it("as old lines are dropped, and on the oldest left once its own is", async () => {
    const t = await made(lines(15), { scrollback: 10 });
    t.copy.enter();
    for (let i = 0; i < 8; i++) t.press("k");
    t.press("0");
    expect(t.here()).toBe("line 6");
    const before = t.screen();
    await t.write("\r\na\r\nb");
    expect([t.screen(), t.here()]).toEqual([before, "line 6"]);
    await t.write(`\r\n${lines(10)}`);
    expect(t.here()).toBe(t.screen()[0]);
    expect(t.term.buffer.active.viewportY).toBe(0);
  });

  it("with the selection, as output arrives", async () => {
    const t = await made(lines(8));
    t.copy.enter();
    t.press("g", "0", "v", "j", "$");
    await t.write(`\r\n${lines(20)}`);
    expect(await t.yank()).toBe("line 0\nline 1");
  });

  it("as a new width wraps lines anew", async () => {
    const long = "0123456789 abcdefghij ABCDEFGHIJ klmnopqrst";
    const t = await made(`${lines(3)}\r\n${long}\r\n${lines(6)}`, { cols: 40 });
    t.copy.enter();
    t.press("g", "j", "j", "j", "w", "w", "v", "e");
    expect(t.here().startsWith("J")).toBe(true);
    for (const cols of [12, 60, 25]) {
      t.term.resize(cols, 5);
      t.copy.resized();
      expect(t.here().startsWith("J")).toBe(true);
      expect(t.term.getSelection()).toBe("ABCDEFGHIJ");
    }
  });

  it("as a wide character leaves a cell empty at the end of a row", async () => {
    const t = await made("abcd漢字efgh\r\n", { cols: 20 });
    t.copy.enter();
    t.press("g", "0", "v", "$");
    t.term.resize(5, 5);
    t.copy.resized();
    expect(t.here()).toBe("h");
    expect(t.term.getSelection()).toBe("abcd漢字efgh");
    t.press("/");
    expect(t.copy.find("d漢字", false)).toBe(true);
    expect(t.here()).toBe("d");
  });

  it("on the alternate screen at its place, whatever is drawn", async () => {
    const t = await made(`${lines(8)}\x1b[?1049h\x1b[Hone\r\ntwo\r\nsix`);
    t.copy.enter();
    t.press("g", "j", "0");
    expect(t.here()).toBe("two");
    await t.write("\x1b[Hnew\r\nnew too");
    expect(t.here()).toBe("new too");
    expect(t.copy.place.value).toEqual({ at: 0, of: 0 });
  });

  it("on the oldest line once the screen is reset", async () => {
    const t = await made(lines(8));
    await reading(t);
    t.copy.lost();
    t.term.reset();
    await t.write(lines(3));
    expect(t.here()).toBe("line 0");
  });
});

describe("searching", () => {
  const text = "Apple pie\r\nbanana\r\nan apple\r\nAPPLE\r\nthe end";

  it("goes on and round, n the same way and N the other", async () => {
    const t = await made(text, { rows: 10 });
    t.copy.enter();
    t.press("g", "0");
    expect(t.copy.find("apple", true)).toBe(true);
    expect(t.here()).toBe("apple");
    t.press("n");
    expect(t.here()).toBe("APPLE");
    t.press("n");
    expect(t.here()).toBe("Apple pie");
    t.press("N");
    expect(t.here()).toBe("APPLE");
  });

  it("up, and with a capital only as written", async () => {
    const t = await made(text, { rows: 10 });
    t.copy.enter();
    expect(t.copy.find("Apple", false)).toBe(true);
    expect(t.here()).toBe("Apple pie");
    t.press("n");
    expect(t.here()).toBe("Apple pie");
    expect(t.copy.find("apple", false)).toBe(true);
    expect(t.here()).toBe("APPLE");
  });

  it("twice in one line, across a wrap, and after wide characters", async () => {
    const t = await made("漢🙂 xy and xy 0123456789 needle", { rows: 6 });
    t.copy.enter();
    t.press("g", "0");
    t.copy.find("xy", true);
    expect(t.here().startsWith("xy and")).toBe(true);
    t.press("n");
    expect(t.here().startsWith("xy 0")).toBe(true);
    expect(t.copy.find("needle", true)).toBe(true);
    t.press("v", "e");
    expect(await t.yank()).toBe("needle");
  });

  it("moves nothing when there is none", async () => {
    const t = await made(text, { rows: 10 });
    t.copy.enter();
    t.press("g", "0", "j");
    expect(t.copy.find("cherry", true)).toBe(false);
    t.press("n");
    expect(t.here()).toBe("banana");
  });

  it("reads a long history in slices, and gives up at a key", async () => {
    const t = await made(`needle\r\n${lines(3000)}`, { scrollback: 5000 });
    // Every look at the clock finds the slice spent.
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 100));
    t.copy.enter();
    const found = t.copy.find("needle", false);
    expect(found).toBeInstanceOf(Promise);
    await t.write(`\r\n${lines(100)}`);
    expect(await found).toBe(true);
    expect(t.here()).toBe("needle");
    t.press("G");
    void t.copy.find("needle", false);
    t.press("g", "j");
    await new Promise((done) => setTimeout(done, 50));
    expect(t.here()).toBe("line 0");
    clock.mockRestore();
  });

  it("opens by / ? Ctrl+S and Ctrl+R", async () => {
    const t = await made(text);
    t.copy.enter();
    for (const [key, down] of [["/", true], ["?", false], [ctrl("s"), true], [ctrl("r"), false]] as const) {
      t.press(key);
      expect(t.copy.search.value).toEqual({ down, missed: false });
      t.copy.search.value = undefined;
    }
  });
});

it("says the mode, and the line as it moves", async () => {
  const t = await made("one\r\ntwo\r\ntwo");
  t.copy.enter();
  expect(t.copy.said.value).toBe("Copy mode");
  t.press("g");
  expect(t.copy.said.value).toBe("one");
  t.press("j");
  expect(t.copy.said.value).toBe("two");
  t.press("j");
  expect(t.copy.said.value).toBe("two\u00a0");
});
