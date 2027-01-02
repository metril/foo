// Getting to any session or pane by the keyboard alone: the picker, the filter
// and Activity on every side, with states that real programs report.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, test, reload } from "./fixture.ts";

const SHOTS = join(import.meta.dirname, "../../build/web/shots");
const SIDES = ["left", "right", "top", "bottom"] as const;
const FOO = join(import.meta.dirname, "../../build/dist/foo");

const picker = (page: Page) => page.locator("dialog.picker");
const words = (page: Page) => picker(page).locator("input");
const hit = (page: Page) => page.locator('.hit[aria-selected="true"] .name');
const terminal = (page: Page) => page.locator(".pane.focused textarea");
const focused = (page: Page) => page.locator(".pane.focused h2");

async function tmux(page: Page, key: string): Promise<void> {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

/**
 * A session of two panes, and one each that an agent says waits, has finished
 * and works, and one that rang.
 */
async function fill(host: Host, page: Page, faults: Faults): Promise<void> {
  const run = (then: string) => ["--", "sh", "-c", `{ sleep 1; ${then}; } & exec sleep 600`];
  const made: [string, string[]][] = [
    ["api", []],
    ["Add currency field", run(`${FOO} agent waiting "Add the index now? It locks the table for about a minute, so say when."`)],
    ["Nightly build", run(`${FOO} agent done`)],
    ["Queue worker", run(`${FOO} agent working`)],
    ["Release notes", ["--", "sh", "-c", "sleep 1; printf '\\a'; exec sleep 600"]],
  ];
  mkdirSync(host.file("work"));
  const ids: number[] = [];
  for (const [, args] of made) ids.push((JSON.parse(await host.run(["new", "--json", "--cwd", host.file("work"), ...args])) as { pane: number }).pane);
  await Promise.all(made.map(([name], i) => host.rename(ids[i]!, name)));
  await host.place({ to: { case: "beside", value: { pane: ids[0]! } } });
  await logIn(page, faults, await host.web());
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await expect(terminal(page)).toBeFocused();
  await expect(page.locator(".sidebar .row.needs[data-session]")).toHaveCount(2);
  await expect.poll(() => page.title()).toMatch(/^● /);
}

async function choose(page: Page, side: string): Promise<void> {
  await page.evaluate((side) => localStorage.setItem("foo.list", JSON.stringify({ side })), side);
  await reload(page);
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await expect(terminal(page)).toBeFocused();
}

/** Inside the window, and nothing in it spills out of it or over another part. */
async function sound(page: Page, selector: string, parts: string): Promise<void> {
  // Firefox tells old places for what `content-visibility` skips until the next frame.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))));
  const faults = await page.locator(selector).evaluate((box, parts) => {
    const faults: string[] = [];
    const out = box.getBoundingClientRect();
    if (out.left < 0 || out.top < 0 || out.right > innerWidth + 0.5 || out.bottom > innerHeight + 0.5) faults.push("leaves the window");
    const doc = document.documentElement;
    if (doc.scrollWidth > innerWidth || doc.scrollHeight > innerHeight) faults.push("the page scrolls");
    // What is scrolled out of sight is not there to overlap.
    const seen = [...box.querySelectorAll(parts)]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const within = el.closest(".acts, .hits, .rows")?.getBoundingClientRect();
        return r.width && r.height && (!within || (r.top >= within.top - 1 && r.bottom <= within.bottom + 1));
      })
      .map((el) => el.getBoundingClientRect());
    for (const [i, a] of seen.entries()) {
      if (a.left < out.left - 1 || a.right > out.right + 1) faults.push(`part ${i} is cut by a side`);
      for (const b of seen.slice(i + 1)) {
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) faults.push(`part ${i} overlaps another`);
      }
    }
    return faults;
  }, parts);
  expect(faults, selector).toEqual([]);
}

async function shots(page: Page, name: string, selector: string, parts: string, browserName: string): Promise<void> {
  for (const [width, height] of [[480, 320], [1280, 800]] as const) {
    await page.setViewportSize({ width, height });
    await sound(page, selector, parts);
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      if (browserName === "chromium") await page.screenshot({ path: join(SHOTS, `${name}-${width}-${scheme}.png`) });
    }
  }
}

test("reaches any session and pane by the picker, on every side", async ({ page, host, faults, browserName }) => {
  test.slow();
  await fill(host, page, faults);
  for (const side of SIDES) {
    await choose(page, side);
    await tmux(page, "w");
    await expect(words(page)).toBeFocused();
    // What needs you is first, and the current pane last.
    await expect(picker(page).locator(".hit").first()).toHaveClass(/needs/);
    await expect(picker(page).locator(".hit").last()).toHaveAttribute("id", `hit-p${await page.locator(".pane.focused").getAttribute("data-pane")}`);
    await shots(page, `picker-${side}`, "dialog.picker", ".hit > *, .hint > span", browserName);
    // A bar too narrow for all says how many more, which opens the sessions.
    if (side === "top" || side === "bottom") {
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 480, height: 320 });
      await page.locator(".bar .more").click();
      await expect(picker(page).locator(".hit")).toHaveCount(5);
      await page.keyboard.press("Escape");
      await expect(terminal(page)).toBeFocused();
      await page.setViewportSize({ width: 1280, height: 800 });
      await tmux(page, "w");
    }
    await page.keyboard.type("queue");
    await expect(hit(page)).toHaveText("Queue worker");
    await page.keyboard.press("Enter");
    await expect(picker(page)).toHaveCount(0);
    await expect(focused(page)).toHaveText("sleep");
    await expect(page).toHaveTitle(/Queue worker/);
    await expect(terminal(page)).toBeFocused();

    // Back to one of the two panes of the first, by its words alone.
    await page.keyboard.press("Shift+Alt+K");
    await page.keyboard.type("api shell");
    await expect(picker(page).locator(".hit")).not.toHaveCount(0);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(page.locator(".slot:not([hidden]) .pane")).toHaveCount(2);
    await expect(terminal(page)).toBeFocused();

    // Sessions alone, a number's jump, and Escape back to where it was.
    await tmux(page, "s");
    await expect(picker(page).locator(".hit")).toHaveCount(5);
    await page.keyboard.press("Control+p");
    await expect(picker(page).locator(".hit").last()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(picker(page)).toHaveCount(0);
    await expect(terminal(page)).toBeFocused();
    await tmux(page, "s");
    const third = (await picker(page).locator(".hit .name").nth(2).textContent())!;
    await page.keyboard.press("Alt+3");
    await expect(picker(page)).toHaveCount(0);
    await expect(page).toHaveTitle(new RegExp(third));

    // Ctrl+Return shows it beside what is there.
    await tmux(page, "s");
    await page.keyboard.type("nightly");
    await page.keyboard.press("Control+Enter");
    await expect(focused(page)).toHaveText("sleep");
    await expect(page.locator(".slot:not([hidden]) .pane")).not.toHaveCount(1);
    await tmux(page, "d");
    await tmux(page, "s");
    await page.keyboard.type("api");
    await page.keyboard.press("Enter");
    await expect(page.locator(".slot:not([hidden]) .pane")).toHaveCount(2);
  }
});

test("lets no key typed in the picker or the filter reach a program", async ({ page, host, faults }) => {
  await host.session();
  await logIn(page, faults, await host.web());
  await expect(terminal(page)).toBeFocused();
  await page.keyboard.type("clear; echo OPEN; cat > typed\n");
  await expect(page.locator(".xterm-rows")).toContainText("OPEN");
  for (const open of [() => tmux(page, "w"), () => page.keyboard.press("Shift+Alt+F")]) {
    await open();
    await expect(page.locator("input:focus")).toBeVisible();
    await page.keyboard.type("x12?");
    // Held.
    for (let i = 0; i < 4; i++) await page.keyboard.down("q");
    await page.keyboard.up("q");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Escape");
    await expect(terminal(page)).toBeFocused();
  }
  // The Return that chooses, held, goes no further than the picker.
  await tmux(page, "s");
  await expect(words(page)).toBeFocused();
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(terminal(page)).toBeFocused();
  await page.keyboard.type("done\n");
  await expect.poll(() => {
    try {
      return host.read("typed");
    } catch {
      return "";
    }
  }).toBe("done\n");
});

test("narrows the list on a side, and goes down into it", async ({ page, host, faults, browserName }) => {
  test.slow();
  await fill(host, page, faults);
  const field = page.locator(".filter input");
  const names = page.locator(".sidebar .row[data-session] .name");
  for (const side of ["left", "right"] as const) {
    await choose(page, side);
    await page.keyboard.press("Shift+Alt+F");
    await expect(field).toBeFocused();
    await page.keyboard.type("night");
    await expect(names).toHaveText(["Nightly build"]);
    await shots(page, `filter-${side}`, ".sidebar", ".foot .filter > *, .rows .row, .tools > *", browserName);
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".sidebar .row[data-session]")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveTitle(/Nightly build/);
    await expect(terminal(page)).toBeFocused();
    await expect(field).toHaveValue("night");

    await page.keyboard.press("Shift+Alt+S");
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(names).toHaveCount(5);
    await page.keyboard.press("/");
    await expect(field).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".sidebar [data-key]:focus")).toBeVisible();
    await page.keyboard.press("Shift+Alt+S");
    await expect(terminal(page)).toBeFocused();
    await tmux(page, "s");
    await page.keyboard.type("api");
    await page.keyboard.press("Enter");
    await expect(page.locator(".slot:not([hidden]) .pane")).toHaveCount(2);
  }
});

test("shows in Activity what needs you, works and is done, on every side", async ({ page, host, faults, browserName }) => {
  test.slow();
  await fill(host, page, faults);
  // A command that runs long enough for its end to be news.
  await page.keyboard.type("sleep 11\n");
  await tmux(page, "s");
  await page.keyboard.type("queue");
  await page.keyboard.press("Enter");
  await expect(page.locator(".sidebar .row.done[data-session]")).toHaveCount(2, { timeout: 30_000 });
  const acts = page.locator(".act");
  for (const side of SIDES) {
    await page.evaluate((side) => localStorage.setItem("foo.list", JSON.stringify({ side })), side);
    await reload(page);
    await expect(terminal(page)).toBeFocused();
    await page.keyboard.press("Shift+Alt+A");
    await expect(acts.first()).toBeFocused();
    await expect(page.locator(".acts h2")).toHaveText(["Needs you", "Working", "Done"]);
    await expect(page.locator(".activity")).toHaveAttribute("aria-label", "Activity, 2 need you");
    await expect(acts).toHaveCount(5);
    await expect(page.locator(".act .text")).toContainText("Add the index");
    const panel = side === "top" || side === "bottom";
    await shots(page, `activity-${side}`, panel ? ".activity" : ".sidebar", panel ? ".act, .filter > *" : ".act, .tools > *", browserName);
    await page.keyboard.press("ArrowDown");
    await expect(acts.nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".activity")).toHaveCount(0);
    await expect(terminal(page)).toBeFocused();

    if (panel) {
      await page.keyboard.press("Shift+Alt+A");
      // The one that works: visiting it changes no state.
      await page.keyboard.type("queue");
      await expect(page.locator(".activity input")).toHaveValue("queue");
      await expect(acts).toHaveCount(1);
      await page.keyboard.press("Enter");
      await expect(page.locator(".activity")).toHaveCount(0);
    } else {
      await page.keyboard.press("Shift+Alt+A");
      // The third is the one that works: visiting it changes no state.
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(terminal(page)).toBeFocused();
      // On a side it stays until asked for again.
      await expect(acts).not.toHaveCount(0);
      await page.keyboard.press("Shift+Alt+A");
      await expect(acts).toHaveCount(0);
    }
    await expect(terminal(page)).toBeFocused();
    await tmux(page, "s");
    await page.keyboard.type("queue");
    await page.keyboard.press("Enter");
  }

  // The next pane that needs you, by both keys.
  await page.keyboard.press("Shift+Alt+U");
  await expect(page).toHaveTitle(/Add currency field|Release notes/);
  const first = await page.title();
  await tmux(page, "Alt+n");
  await expect.poll(() => page.title()).not.toBe(first);
  await expect(terminal(page)).toBeFocused();
});
