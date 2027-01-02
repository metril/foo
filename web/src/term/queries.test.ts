import headless from "@xterm/headless";
import type { IParser } from "@xterm/xterm";
import { expect, it } from "vitest";
import { swallowQueries } from "./queries.ts";

const CSI: [Parameters<IParser["registerCsiHandler"]>[0], string][] = [
  [{ final: "c" }, "\x1b[c"],
  [{ prefix: ">", final: "c" }, "\x1b[>c"],
  [{ prefix: "=", final: "c" }, "\x1b[=c"],
  [{ final: "n" }, "\x1b[6n"],
  [{ prefix: "?", final: "n" }, "\x1b[?6n"],
  [{ intermediates: "$", final: "p" }, "\x1b[4$p"],
  [{ prefix: "?", intermediates: "$", final: "p" }, "\x1b[?25$p"],
  [{ prefix: ">", final: "q" }, "\x1b[>q"],
  [{ prefix: "?", final: "u" }, "\x1b[?u"],
  [{ final: "t" }, "\x1b[18t"],
];
const DCS: [Parameters<IParser["registerDcsHandler"]>[0], string][] = [
  [{ intermediates: "$", final: "q" }, "\x1bP$qm\x1b\\"],
  [{ intermediates: "+", final: "q" }, "\x1bP+q544e\x1b\\"],
];

/** What gets past the page to xterm.js's own handlers, which answer. */
async function reaching(data: string) {
  // xterm.js only asks its handlers about window sizes when allowed to tell.
  const term = new headless.Terminal({ allowProposedApi: true, windowOptions: { getWinSizeChars: true } });
  const reached: string[] = [];
  // The last handler registered is asked first: these are behind the page's.
  const note = (what: string) => () => (reached.push(what), true);
  for (const [id, query] of CSI) term.parser.registerCsiHandler(id, note(query));
  for (const [id, query] of DCS) term.parser.registerDcsHandler(id, note(query));
  for (const osc of [4, 10, 11, 12]) term.parser.registerOscHandler(osc, (text) => note(`${osc};${text}`)());
  swallowQueries(term.parser);
  await new Promise<void>((done) => term.write(data, done));
  return reached;
}

it.each([
  ...CSI.map(([, query]) => query),
  ...DCS.map(([, query]) => query),
  "\x1b]4;1;?\x07",
  "\x1b]4;1;?;2;?\x07",
  "\x1b]10;?\x07",
  "\x1b]11;?\x07",
  "\x1b]12;?\x07",
  "\x1b]10;?;?\x07",
])("swallows %j", async (query) => expect(await reaching(query)).toEqual([]));

it("lets colours be set, also beside a query", async () => {
  expect(await reaching("\x1b]4;1;?;2;#ff0000\x07\x1b]10;#010203;?\x07\x1b]11;#000000\x07")).toEqual([
    "4;1;?;2;#ff0000",
    "10;#010203;?",
    "11;#000000",
  ]);
});
