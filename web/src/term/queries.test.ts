import { readFileSync } from "node:fs";
import headless from "@xterm/headless";
import { expect, it } from "vitest";
import { swallowQueries } from "./queries.ts";

// Every query the server is tested to answer as xterm.js does.
const known = JSON.parse(
  readFileSync(new URL("../../../server/crates/foo-vt/tests/xterm-replies.json", import.meta.url), "utf8"),
) as [string, string][];
const more = ["\x1b[5n", "\x1b[6n", "\x1b[?6n", "\x1b[?u", "\x1b[18t", "\x1b]10;?\x07", "\x1b]11;?\x07", "\x1b]4;1;?\x07"];

it("answers no query, as the server does that", async () => {
  const term = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  swallowQueries(term.parser);
  let replies = "";
  term.onData((data) => (replies += data));
  const queries = [...known.map(([query]) => query), ...more].join("");
  await new Promise<void>((done) => term.write(queries, done));
  expect(replies).toBe("");
});
