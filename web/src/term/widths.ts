// As many cells for each character as the server's engine gives it, or lines
// drawn after a reconnect would not be where the program put them. xterm.js's
// Unicode 11 tables, with what differs from the server's, and clusters while a
// program has mode 2027 on. widths.test.ts holds this to the server's vectors.
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IUnicodeVersionProvider, Terminal } from "@xterm/xterm";

type Ranges = [number, number][];

/** From "a b-c", in hex. */
const ranges = (text: string): Ranges =>
  text.split(" ").map((range) => {
    const [from, to = from] = range.split("-");
    return [parseInt(from!, 16), parseInt(to!, 16)];
  });

const ZERO = ranges(
  "5c8-5c9 897-89f 8ca-8d2 b53-b55 c3c d81 ece 115f 180f 1abf-1af0 1dfa 2028-2029 2065 3164 a82c d7b0-d7c6 d7cb-d7fb " +
    "ffa0 fff0-fff8 10d69-10d6d 10eab-10eac 10ecb-10ecf 10ef0-10eff 10f82-10f85 11070 11073-11074 110c2 111cf 11241 " +
    "113bb-113c0 113ce 113d0 113d2 113e1-113e2 1193b-1193c 1193e 11943 11b60 11b62-11b64 11b66 11df0 11f00-11f01 " +
    "11f36-11f3a 11f40 11f42 11f5a 13440 13447-13455 1611e-16129 1612d-1612f 16d63 16d67-16d6a 16fe4 1cf00-1cf2d " +
    "1cf30-1cf46 1d127-1d128 1d25b-1d25c 1e08f 1e2ae 1e4ec-1e4ef 1e5ee-1e5ef 1e6e3 1e6e6 1e6ee-1e6ef 1e6f5 e0000 " +
    "e0002-e001f e0080-e00ff e01f0-e0fff",
);
const ONE = ranges("600-605 6dd 70f 8e2 1734 fff9-fffb 110bd 110cd 1171e 13430-13438 1f93b 1f946");
const TWO = ranges(
  "2630-2637 268a-268f 2e3a-2e3b 2ffc-2fff 31bb-31bf 31e4-31e5 31ef 4dc0-4dff 16ff0-16ff6 187f8-187ff 18af3-18cda " +
    "18cff-18d20 18d80-18df2 18e00-19191 191a0-191d2 1aff0-1aff3 1aff5-1affb 1affd-1affe 1b11f-1b128 1b132 1b155 " +
    "1b168 1d300-1d356 1d360-1d376 1f1ae 1f1e6-1f1ff 1f6d6-1f6d9 1f6dc-1f6df 1f6fb-1f6fc 1f7da 1f7f0 1f90c 1f972 " +
    "1f977-1f979 1f9a3-1f9a4 1f9ab-1f9ad 1f9cb-1f9cc 1fa74-1fa77 1fa7b-1fa7c 1fa83-1fa8f 1fa96-1fac6 1fac8 " +
    "1facc-1fadd 1fadf-1faeb 1faef-1fafa",
);
/** Where mode 2027 finds emoji. */
const EMOJI = ranges("a9 ae 203c 2049 2122 2139 2194-2bff 3030 303d 3297 3299 1f000-1faff");

function within(table: Ranges, c: number): boolean {
  let low = 0;
  let high = table.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [from, to] = table[middle]!;
    if (c < from) high = middle - 1;
    else if (c > to) low = middle + 1;
    else return true;
  }
  return false;
}

// What is remembered of the cluster before, in xterm.js's join state.
const EMOJI_BASE = 1;
/** Takes the emoji variation selector. */
const SELECTABLE = 2;
const JOINER = 4;
const LONE_FLAG_HALF = 8;

const isFlagHalf = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
// xterm.js's packing of the join state, width and whether to join.
const pack = (state: number, width: number, join: boolean) => (state << 3) | (width << 1) | Number(join);

export function useServerWidths(term: Pick<Terminal, "unicode" | "parser">) {
  let unicode11!: IUnicodeVersionProvider;
  new Unicode11Addon().activate({ unicode: { register: (p: IUnicodeVersionProvider) => (unicode11 = p) } } as unknown as Terminal);
  let clusters = false;

  const wcwidth = (c: number): 0 | 1 | 2 => {
    // Nothing in the tables is below this.
    if (c < 0x5c8) return unicode11.wcwidth(c);
    if (within(TWO, c)) return 2;
    if (within(ZERO, c)) return 0;
    return within(ONE, c) ? 1 : unicode11.wcwidth(c);
  };

  const charProperties = (c: number, preceding: number): number => {
    // Most output: printable ASCII, which is one column and joins nothing.
    if (c < 0x7f) return pack(c === 0x23 || c === 0x2a || (c >= 0x30 && c <= 0x39) ? SELECTABLE : 0, 1, false);
    const state = preceding >> 3;
    const before = (preceding >> 1) & 3;
    let width: number = wcwidth(c);
    const emoji = within(EMOJI, c);
    const own = (emoji ? EMOJI_BASE | SELECTABLE : 0) | (isFlagHalf(c) ? LONE_FLAG_HALF : 0);

    if (clusters && before) {
      const toned = c >= 0x1f3fb && c <= 0x1f3ff && state & EMOJI_BASE;
      const joined = state & JOINER && emoji;
      const flag = state & LONE_FLAG_HALF && isFlagHalf(c);
      if (toned || joined || flag) return pack(flag ? 0 : state & ~JOINER, before, true);
    }
    // A character of no width goes with the one before it, if there is one.
    if (width === 0 && before) {
      if (clusters && c === 0xfe0f && state & SELECTABLE) width = 2;
      const next = c === 0x200d && state & EMOJI_BASE ? state | JOINER : state & ~JOINER;
      return pack(next, Math.max(width, before), true);
    }
    return pack(own, width, false);
  };

  const provider = { version: "server", wcwidth, charProperties };
  term.unicode.register(provider);
  term.unicode.activeVersion = provider.version;

  const mode = (on: boolean) => (params: (number | number[])[]) => {
    if (params.includes(2027)) clusters = on;
    // xterm.js still does the rest of the sequence.
    return false;
  };
  term.parser.registerCsiHandler({ prefix: "?", final: "h" }, mode(true));
  term.parser.registerCsiHandler({ prefix: "?", final: "l" }, mode(false));
  const reset = () => void (clusters = false);
  term.parser.registerEscHandler({ final: "c" }, () => (reset(), false));

  return { provider, reset };
}
