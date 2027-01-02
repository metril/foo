// What the page may cost (docs/budgets.json). Run alone: `scripts/web.sh e2e
// --project=budgets`. The times are of xterm.js drawing with
// elements, which is what can be watched.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, popup, shell, Term, test, Wire } from "./fixture.ts";
import { FrameReader, OUTPUT, SNAPSHOT } from "../src/wire/frames.ts";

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
        const rows = document.querySelector(".pane.focused .term .xterm-rows")!;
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

/** The middle one of the times, which one slow run does not move. */
const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!;

const pane = (page: Page, id: number) => page.locator(`.pane[data-pane="${id}"]`);

/** Protocol bytes: the login's text messages are the same for any pane. */
const bytes = (frames: (string | Buffer)[]) => frames.reduce((sum, f) => sum + (typeof f === "string" ? 0 : f.length), 0);

/** A tab of `1 << times` shells in a grid, on the page, the first with the keyboard. */
async function grid(host: Host, page: Page, faults: Faults, times: number): Promise<number[]> {
  const panes = [await host.session()];
  for (let i = 0; i < times; i++) {
    for (const beside of [...panes]) panes.push(await host.place({ to: { case: "beside", value: { pane: beside, down: i % 2 === 1 } } }));
  }
  await logIn(page, faults, await host.web());
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(panes.length);
  for (const id of panes) await expect(pane(page, id).locator(".xterm-rows")).toContainText("$");
  await pane(page, panes[0]!).locator("header").click();
  await expect(pane(page, panes[0]!).locator("textarea")).toBeFocused();
  return panes;
}

/** Gives a pane of the grid the keyboard, and types a line in it. */
async function run(page: Page, id: number, line: string): Promise<void> {
  await pane(page, id).locator("header").click();
  await expect(pane(page, id).locator("textarea")).toBeFocused();
  await new Term(page).enter(line);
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

// The 20 MB flood measures mostly the server, which drops a backlog over 1 MiB
// for a snapshot. This one stays under that, so the page takes every byte.
test("900 KB of output, every byte to the page", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  const wire = new Wire(page);
  await term.reload();
  await term.ready();
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    await term.type(`clear; yes ${"0123456789".repeat(7)} | head -c 900000; echo; echo END$((${i}+100))`);
    await wire.quiet(200);
    wire.down.length = 0;
    times.push(await timed(page, `END${i + 100}`, () => page.keyboard.press("Enter")));
    let snapshots = 0;
    let output = 0;
    const frames = new FrameReader((type, _, payload) => {
      if (type === SNAPSHOT) snapshots++;
      if (type === OUTPUT) output += payload.length;
    });
    for (const frame of wire.down) if (typeof frame !== "string") frames.push(frame);
    expect(snapshots, "nothing was dropped for a snapshot").toBe(0);
    expect(output).toBeGreaterThan(900_000);
  }
  console.log(`RESULT 900 KB, each: ${times.map(Math.round).join(" ")} ms`);
  within("web_flood_page_ms", median(times), budgets.web_flood_page_ms! * SLACK);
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
  expect(bytes(wire.down), "a screen with its history came").toBeGreaterThan(10_000);
  within("reattach_bytes_up", bytes(wire.up));
  within("reattach_bytes_down", bytes(wire.down));
});

test("from a key to the screen with four panes, one flooding", async ({ page, host, faults }) => {
  const [typing, flooding] = await grid(host, page, faults, 2);
  await run(page, flooding!, "yes 0123456789012345678901234567890123456789");
  await expect(pane(page, flooding!).locator(".xterm-rows")).toContainText("0123456789");
  await run(page, typing!, "clear");
  const keys = "qzjxvkwyfgqzjxvkwyfgqzjxvkwyfg";
  const times: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    times.push(await timed(page, keys.slice(0, i + 1), () => page.keyboard.press(keys[i]!)));
  }
  within("web_key_ms", median(times), budgets.web_key_ms! * SLACK);
});

test("20 MB of output in one of four panes", async ({ page, host, faults }) => {
  const [typing] = await grid(host, page, faults, 2);
  const term = new Term(page);
  const times: number[] = [];
  for (let i = 1; i <= 3; i++) {
    await expect(pane(page, typing!).locator("textarea")).toBeFocused();
    await term.type(`clear; yes ${"0123456789".repeat(7)} | head -c 20000000; echo; echo END$((${i}+0))`);
    times.push(await timed(page, `END${i}`, () => page.keyboard.press("Enter")));
  }
  within("web_flood_ms", median(times), budgets.web_flood_ms! * SLACK);
});

test("sixteen panes all show their text", async ({ page, host, faults }) => {
  const panes = await grid(host, page, faults, 4);
  await expect(page.locator(".slot:not([hidden]) .pane")).toHaveCount(16);
  // Each its own words, which no other pane has.
  for (const [i, id] of panes.entries()) await run(page, id, `echo P$((${i}+100))`);
  for (const [i, id] of panes.entries()) await expect(pane(page, id).locator(".xterm-rows")).toContainText(`P${i + 100}`);
});

test("coming back to a recent pane", async ({ page, host, faults }) => {
  host.write("server.log", log(2500));
  await host.session();
  const wire = new Wire(page);
  await logIn(page, faults, await host.web());
  const term = new Term(page);
  await term.ready();
  await term.enter("clear; cat server.log; echo logged$((1+1))");
  await term.shows(/^logged2$/m);
  await host.session();
  const rows = page.locator(".row[data-session]");
  await rows.nth(1).click();
  await term.ready();
  await term.shows(/^\$$/m);
  await wire.quiet();
  wire.up.length = wire.down.length = 0;
  await rows.nth(0).click();
  await term.ready();
  await term.shows(/^logged2$/m);
  await wire.quiet();
  expect(wire.frames, "the pane was asked for again").toBeGreaterThan(0);
  within("web_recent_bytes", bytes(wire.up) + bytes(wire.down));
});

/**
 * Notes what is yet to run by a clock: timers, and frames asked for. Before the
 * page's own scripts.
 */
function clocks(): void {
  const pending = new Map<string, string>();
  let ran = 0;
  Object.assign(window, { clocks: () => ({ ran, pending: [...pending.values()] }) });
  for (const [set, clear] of [["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"], ["requestAnimationFrame", "cancelAnimationFrame"]] as const) {
    const real = window[set] as (...args: unknown[]) => number;
    const drop = window[clear] as (id: number) => void;
    Object.assign(window, {
      [set]: (run: (...args: unknown[]) => void, ...rest: unknown[]) => {
        const id = real.call(
          window,
          (...args: unknown[]) => {
            ran++;
            if (set !== "setInterval") pending.delete(set + id);
            run(...args);
          },
          ...rest,
        );
        pending.set(set + id, `${set} ${rest[0] ?? ""} ${String(run).slice(0, 80)}`);
        return id;
      },
      [clear]: (id: number) => {
        pending.delete(set + id);
        drop.call(window, id);
      },
    });
  }
}

test("an idle page sends nothing and runs no timer", async ({ page, host, faults }) => {
  await page.addInitScript(clocks);
  for (let i = 0; i < 60; i += 10) await Promise.all(Array.from({ length: 10 }, () => host.session()));
  const wire = new Wire(page);
  await logIn(page, faults, await host.web());
  const term = new Term(page);
  await term.ready();
  await term.shows(/^\$/m);
  // Copy mode, a window of its own and the picker, each used and left.
  await page.keyboard.press("Control+b");
  await page.keyboard.press("[");
  await expect(page.locator(".copy-cursor")).toBeVisible();
  await page.keyboard.press("q");
  await expect(page.locator(".copy-cursor")).toHaveCount(0);
  const own = await popup(page, () => page.keyboard.press("Shift+Alt+O"));
  await expect(own.locator(".term.live")).toBeVisible();
  await own.close();
  await page.bringToFront();
  await term.ready();
  await page.keyboard.press("Control+b");
  await page.keyboard.press("w");
  await expect(page.locator("dialog.picker")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.picker")).toHaveCount(0);
  await term.ready();

  type Clocks = { ran: number; pending: string[] };
  const read = () => page.evaluate(() => (window as unknown as { clocks(): Clocks }).clocks());
  // What was said, and the window that closed, have had their time.
  await expect.poll(async () => (await read()).pending, { timeout: 30_000 }).toEqual([]);
  await wire.quiet();
  wire.up.length = wire.down.length = 0;
  const before = (await read()).ran;
  await page.waitForTimeout(5_000);
  const after = await read();
  expect([after.ran - before, after.pending], "timers while idle").toEqual([0, []]);
  expect(wire.frames, "frames while idle").toBe(0);
  within("idle_bytes_up", bytes(wire.up));
  within("idle_bytes_down", bytes(wire.down));
});

test("memory after fifty panes, tabs and session switches", async ({ page, context, host, faults }) => {
  const term = await shell(host, page, faults);
  const cdp = await context.newCDPSession(page);
  const held = async () => {
    // Twice: what the first lets go of may hold more.
    for (let i = 0; i < 2; i++) await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize } = await cdp.send("Runtime.getHeapUsage");
    const { nodes, jsEventListeners } = await cdp.send("Memory.getDOMCounters");
    return { kib: usedSize / 1024, nodes, listeners: jsEventListeners };
  };
  const focused = page.locator(".pane.focused");
  const tmux = async (key: string) => {
    await page.keyboard.press("Control+b");
    await page.keyboard.press(key);
  };
  const on = async (pane: string) => {
    await expect(focused).toHaveAttribute("data-pane", pane);
    await expect(focused.locator("textarea")).toBeFocused();
  };
  const cycle = async () => {
    const first = (await focused.getAttribute("data-pane"))!;
    // A pane beside it, then a tab: both made and ended.
    for (const make of ["%", "c"]) {
      await tmux(make);
      await expect(focused).not.toHaveAttribute("data-pane", first);
      await expect(focused.locator(".xterm-rows")).toContainText("$");
      await expect(focused.locator("textarea")).toBeFocused();
      await tmux("x");
      await on(first);
    }
    // To the other session and back.
    await tmux(")");
    await expect(focused).not.toHaveAttribute("data-pane", first);
    await tmux("(");
    await on(first);
  };
  await host.session();
  // What is made once is made before the first look.
  for (let i = 0; i < 5; i++) await cycle();
  await term.ready();
  const before = await held();
  for (let i = 0; i < 50; i++) await cycle();
  const after = await held();
  console.log(`RESULT heap ${Math.round(before.kib)} KiB, then ${Math.round(after.kib)}; nodes ${before.nodes}, ${after.nodes}; listeners ${before.listeners}, ${after.listeners}`);
  within("web_panes_kept_kib", after.kib - before.kib);
  expect(after.nodes - before.nodes, "DOM nodes kept").toBeLessThan(50);
  expect(after.listeners - before.listeners, "listeners kept").toBeLessThan(10);
});
