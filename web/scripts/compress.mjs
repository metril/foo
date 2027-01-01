// Writes .br and .gz beside every compressible file of the built page, and
// fails when the page has grown past its budget.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const LIMIT = 400 * 1024;
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".txt"]);
const dist = new URL("../../build/web/dist", import.meta.url).pathname;

let total = 0;
for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name === "version") continue;
  const file = join(entry.parentPath, entry.name);
  const body = readFileSync(file);
  if (!COMPRESSIBLE.has(extname(file))) {
    total += body.length;
    continue;
  }
  const br = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } });
  writeFileSync(`${file}.br`, br);
  writeFileSync(`${file}.gz`, gzipSync(body, { level: 9 }));
  total += br.length;
}
// All of it, which is more than a first load takes.
console.log(`page: ${total} bytes with brotli, of ${LIMIT}`);
if (total > LIMIT) {
  console.error("the page is over its size limit");
  process.exit(1);
}
