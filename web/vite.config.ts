/// <reference types="vitest/config" />
import { mkdirSync, writeFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { licenses } from "./scripts/licenses.mjs";

const version = process.env.FOO_WEB_VERSION || "dev";
const dist = "../build/web/dist";

/** `foo web`'s build reads the version from here; it is not served. */
const versionFile: Plugin = {
  name: "foo-version",
  writeBundle() {
    mkdirSync(dist, { recursive: true });
    writeFileSync(`${dist}/version`, `${version}\n`);
  },
};

export default defineConfig({
  define: { __VERSION__: JSON.stringify(version) },
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  build: {
    outDir: dist,
    emptyOutDir: true,
    // The CSP takes nothing from data: URLs but images.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  // e2e/ is Playwright's.
  test: { include: ["src/**/*.test.{ts,tsx}"] },
  plugins: [versionFile, licenses("../build/web/licenses")],
});
