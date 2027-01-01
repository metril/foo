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
  // Colours: setting one is shown, asking for it is not answered.
  for (const osc of [4, 10, 11, 12]) parser.registerOscHandler(osc, (data) => data.split(";").includes("?"));
}
