// The server answers a program's queries, once. The page swallows every one, or
// the program would get two answers.
import type { IParser } from "@xterm/xterm";

const CSI = [
  { final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" },
  { final: "n" }, { prefix: "?", final: "n" },
  { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" },
  { prefix: ">", final: "q" }, { prefix: "?", final: "u" }, { final: "t" },
];

export function swallowQueries(parser: IParser): void {
  const done = () => true;
  for (const id of CSI) parser.registerCsiHandler(id, done);
  parser.registerDcsHandler({ intermediates: "$", final: "q" }, done);
  parser.registerDcsHandler({ intermediates: "+", final: "q" }, done);
  // Colours: one that only asks is swallowed. One that also sets is left to
  // xterm.js, and its answer dropped as it comes (reports.ts).
  const asks = (spec: string) => spec === "?";
  // OSC 4 is pairs of an index and a colour; 10 to 12 are colours.
  parser.registerOscHandler(4, (data) => data.split(";").filter((_, i) => i % 2).every(asks));
  for (const osc of [10, 11, 12]) parser.registerOscHandler(osc, (data) => data.split(";").every(asks));
}
