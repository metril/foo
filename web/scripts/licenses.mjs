// A Vite plugin: writes the licence text of every package with code in the
// bundle to `out`, and fails the build when one has none.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// For packages that ship no text.
const spare = fileURLToPath(new URL("../licenses", import.meta.url));
const text = /^(licen[cs]e|copying|notice)/i;

/** The directory of the package that `id` is in, or undefined for our own. */
function packageDir(id) {
  // Vite's own helpers are virtual modules.
  if (id.startsWith("\0vite/")) return fileURLToPath(new URL("../node_modules/vite", import.meta.url));
  return /^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1];
}

export function licenses(out) {
  return {
    name: "foo-licenses",
    generateBundle(_, bundle) {
      const chunks = Object.values(bundle).filter((file) => file.type === "chunk");
      const dirs = new Set(chunks.flatMap((chunk) => chunk.moduleIds.map(packageDir)));
      dirs.delete(undefined);
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      for (const dir of dirs) {
        const name = dir.split("/node_modules/").pop().replace("/", "__");
        let from = dir;
        let files = readdirSync(from).filter((file) => text.test(file));
        if (!files.length && existsSync(join(spare, name))) {
          from = join(spare, name);
          files = readdirSync(from);
        }
        if (!files.length) this.error(`no licence text for ${name}: add one under web/licenses/${name}/`);
        for (const file of files) copyFileSync(join(from, file), join(out, `${name}-${file}`));
      }
    },
  };
}
