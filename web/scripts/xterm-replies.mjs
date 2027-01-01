// What xterm.js answers to identity and capability queries, for the server to
// match: `scripts/web.sh replies` writes server/crates/foo-vt/tests/xterm-replies.json.
// An empty reply means it stays silent.
import { writeFile } from 'node:fs/promises';
import xterm from '@xterm/headless';

const dec = [1, 3, 5, 6, 7, 8, 9, 12, 25, 40, 45, 47, 66, 67, 69, 1000, 1002, 1003, 1004, 1005,
  1006, 1007, 1015, 1016, 1035, 1036, 1039, 1045, 1047, 1048, 1049, 2004, 2026, 2027, 2031,
  2033, 2048, 5522, 9999];
const queries = [
  '\x1b[c', // DA1
  '\x1b[>c', // DA2
  '\x1b[=c', // DA3
  '\x1b[>q', // XTVERSION
  '\x1bP+q544e\x1b\\', // XTGETTCAP "TN"
  // DECRQSS: SGR, margins, cursor style, conformance level, protection.
  ...['m', 'r', ' q', '"p', '"q'].map((setting) => `\x1bP$q${setting}\x1b\\`),
  ...[2, 4, 12, 20, 99].map((mode) => `\x1b[${mode}$p`),
  ...dec.map((mode) => `\x1b[?${mode}$p`),
];

const replies = [];
for (const query of queries) {
  const term = new xterm.Terminal({ cols: 80, rows: 24 });
  let reply = '';
  term.onData((data) => (reply += data));
  await new Promise((done) => term.write(query, done));
  replies.push([query, reply]);
}
const out = new URL('../../server/crates/foo-vt/tests/xterm-replies.json', import.meta.url);
await writeFile(out, `[\n${replies.map((r) => `  ${JSON.stringify(r)}`).join(',\n')}\n]\n`);
