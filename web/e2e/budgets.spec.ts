// What the page may cost (docs/budgets.json). Run alone: `scripts/web.sh e2e
// --project=budgets`. The times are of xterm.js drawing with
// elements, which is what can be watched.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, shell, test, Wire } from "./fixture.ts";

const budgets = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/budgets.json"), "utf8")) as Record<string, number>;
/** CI's machines are slower and shared. */
const SLACK = process.env.CI ? 2 : 1;

function within(name: string, value: number, limit = budgets[name]!): void {
  console.log(`RESULT ${name}: ${Math.round(value * 10) / 10} of ${limit}`);
  expect.soft(value, name).toBeLessThanOrEqual(limit);
}

/** Milliseconds from the key `press` sends until a row of the screen has `wanted`. */
async function timed(page: Page, wanted: string, press: () => Promise<void>): Promise<number> {
  const time = page.evaluate(
    (wanted) =>
      new Promise<number>((done) => {
        let from = 0;
        addEventListener("keydown", () => (from = performance.now()), { capture: true, once: true });
        const rows = document.querySelector(".slot:not([hidden]) .term .xterm-rows")!;
        const observer = new MutationObserver(() => {
          if (!from || ![...rows.children].some((row) => row.textContent!.includes(wanted))) return;
          observer.disconnect();
          done(performance.now() - from);
        });
        observer.observe(rows, { subtree: true, childList: true, characterData: true });
      }),
    wanted,
  );
  // Evaluations run in the order asked: after this one, the watch is in place.
  await page.evaluate(() => 0);
  await press();
  return time;
}

test("the first load", async ({ page, host, faults }) => {
  const sizes: Promise<number>[] = [];
  page.on("requestfinished", (request) =>
    sizes.push(request.sizes().then((s) => s.responseHeadersSize + s.responseBodySize)),
  );
  await shell(host, page, faults);
  await page.waitForLoadState("networkidle");
  within("web_page_bytes", (await Promise.all(sizes)).reduce((a, b) => a + b, 0));
});

test("from a key to the screen", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear");
  const keys = "qzjxvkwyfgqzjxvkwyfgqzjxvkwyfg";
  const times: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    times.push(await timed(page, keys.slice(0, i + 1), () => page.keyboard.press(keys[i]!)));
  }
  times.sort((a, b) => a - b);
  console.log(`RESULT key to screen, 90th percentile: ${Math.round(times[Math.floor(times.length * 0.9)]!)} ms`);
  within("web_key_ms", times[Math.floor(times.length / 2)]!, budgets.web_key_ms! * SLACK);
});

test("20 MB of output", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.type(`clear; yes ${"0123456789".repeat(7)} | head -c 20000000; echo; echo END$((1+1))`);
  const time = await timed(page, "END2", () => page.keyboard.press("Enter"));
  within("web_flood_ms", time, budgets.web_flood_ms! * SLACK);
});

/** A server's log: lines that compress as real ones do, the same each run. */
function log(lines: number): string {
  let seed = 7;
  const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const paths = ["/api/users", "/api/orders", "/health", "/static/app.js", "/api/search"];
  return Array.from(
    { length: lines },
    (_, i) =>
      `2030-01-01T10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z INFO request id=${next(1e9).toString(16)} ` +
      `GET ${paths[next(paths.length)]} status=${next(20) ? 200 : 404} ms=${next(900)}\n`,
  ).join("");
}

test("what reattaching sends", async ({ page, host, faults }) => {
  host.write("server.log", log(2500));
  const term = await shell(host, page, faults);
  await term.enter("clear; cat server.log; echo logged$((1+1))");
  await term.shows(/^logged2$/m);
  const wire = new Wire(page);
  await term.reload();
  await term.shows(/^logged2$/m);
  await wire.quiet();
  // The protocol's bytes: the login's text messages are the same for any pane.
  const bytes = (frames: (string | Buffer)[]) => frames.reduce((sum, f) => sum + (typeof f === "string" ? 0 : f.length), 0);
  expect(bytes(wire.down), "a screen with its history came").toBeGreaterThan(10_000);
  within("reattach_bytes_up", bytes(wire.up));
  within("reattach_bytes_down", bytes(wire.down));
});
