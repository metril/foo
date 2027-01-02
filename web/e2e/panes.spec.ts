// Arranging panes, by keyboard alone, and a second page that sees each change.
import type { Page } from "@playwright/test";
import { expect, logIn, shell, test } from "./fixture.ts";

const shown = (page: Page) => page.locator(".slot:not([hidden]) .pane");
const focused = (page: Page) => page.locator(".pane.focused");
const terminal = (page: Page, pane: number) => page.locator(`.pane[data-pane="${pane}"] textarea`);
const id = async (page: Page) => Number(await focused(page).getAttribute("data-pane"));
const box = async (page: Page, pane: number) => (await page.locator(`.pane[data-pane="${pane}"]`).boundingBox())!;
const rows = (page: Page) => page.locator(".row[data-session]");

/** The prefix, then the key, as a person types them. */
async function tmux(page: Page, key: string): Promise<void> {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

/** The pane that now has the keyboard, once it is not `other` and its shell waits. */
async function next(page: Page, other: number): Promise<number> {
  await expect(focused(page)).not.toHaveAttribute("data-pane", String(other));
  const pane = await id(page);
  await expect(terminal(page, pane)).toBeFocused();
  await expect(page.locator(`.pane[data-pane="${pane}"] .xterm-rows`)).toContainText("$");
  return pane;
}

const focusedIs = async (page: Page, pane: number) => {
  await expect(focused(page)).toHaveAttribute("data-pane", String(pane));
  await expect(terminal(page, pane)).toBeFocused();
};

test("splits, moves about, resizes, moves and closes by keyboard, and a second page follows", async ({ page, context, host, faults }) => {
  const term = await shell(host, page, faults);
  const first = await id(page);
  const second = await context.newPage();
  await logIn(second, faults, await host.link());
  await expect(shown(second)).toHaveCount(1);
  // What follows is the first page's.
  await page.bringToFront();

  await tmux(page, "Shift+Digit5");
  const right = await next(page, first);
  await tmux(page, 'Shift+Quote');
  const below = await next(page, right);
  await expect(shown(page)).toHaveCount(3);
  await expect(shown(second)).toHaveCount(3);
  expect((await box(second, below)).y).toBeGreaterThan((await box(second, right)).y);
  // Nothing of the keys reached a program.
  await expect(page.locator(".slot:not([hidden]) .xterm-rows").first()).not.toContainText("%");

  // Arrows repeat without the prefix, for a short while only: the second is
  // pressed with no wait in between, and the panes that had the keyboard are
  // noted as they go.
  await page.evaluate(() => {
    const had: number[] = ((window as unknown as { had: number[] }).had = []);
    addEventListener("focusin", (event) => {
      const pane = (event.target as Element).closest<HTMLElement>(".pane");
      if (pane && had.at(-1) !== Number(pane.dataset.pane)) had.push(Number(pane.dataset.pane));
    });
  });
  await tmux(page, "ArrowUp");
  await page.keyboard.press("ArrowLeft");
  await focusedIs(page, first);
  expect(await page.evaluate(() => (window as unknown as { had: number[] }).had)).toEqual([right, first]);
  await tmux(page, "o");
  await focusedIs(page, right);
  await tmux(page, ";");
  await focusedIs(page, first);

  const wide = (await box(page, first)).width;
  await tmux(page, "Alt+ArrowRight");
  await expect.poll(async () => (await box(page, first)).width).toBeGreaterThan(wide + 20);
  await expect.poll(async () => (await box(second, first)).width - (await box(second, right)).width).toBeGreaterThan(20);

  await tmux(page, "z");
  await expect(shown(page)).toHaveCount(1);
  await expect(focused(page).locator(".zoomed")).toBeVisible();
  await expect(shown(second)).toHaveCount(3);
  await tmux(page, "z");
  await expect(shown(page)).toHaveCount(3);

  // Change places with the pane after, and keep the places' sizes.
  const [a, b] = [await box(page, first), await box(page, right)];
  await tmux(page, "Shift+BracketRight");
  await expect.poll(async () => Math.round((await box(second, first)).x) - Math.round((await box(second, right)).x)).toBeGreaterThan(-1);
  await focusedIs(page, first);
  await expect.poll(async () => Math.abs((await box(page, right)).width - a.width)).toBeLessThan(3);
  expect(Math.abs((await box(page, right)).x - a.x)).toBeLessThan(3);
  expect(b.x).toBeGreaterThan(a.x);
  await term.enter("echo HERE-$((1+2))");
  await term.shows("HERE-3");

  // The Move mode, from the pane's menu: Escape puts it back, Return keeps.
  const move = async () => {
    await tmux(page, "Shift+Period");
    await page.getByRole("menuitem", { name: "Arrange" }).press("Enter");
    await page.getByRole("menuitem", { name: "Move pane…" }).press("Enter");
    await expect(focused(page).locator(".mode")).toHaveText("Move: arrows, Return keeps, Esc cancels");
  };
  const was = await box(page, first);
  await move();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await box(page, first)).x).toBeLessThan(was.x - 50);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await box(page, first)).x).toBeCloseTo(was.x, 0);
  await move();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  // A column of its own, between the two.
  await expect.poll(async () => (await box(second, first)).x - (await box(second, below)).x).toBeLessThan(-50);
  await focusedIs(page, first);

  // The list of keys, and back.
  await tmux(page, "Shift+Slash");
  await expect(page.getByRole("dialog")).toContainText("Split right");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await focusedIs(page, first);

  // A running program is kept: its session is in the list, and its neighbours fill the space.
  await term.page.keyboard.type("sleep 1000\n");
  await expect(focused(page).locator("h2")).toHaveText("sleep");
  await tmux(page, "x");
  await expect(shown(page)).toHaveCount(2);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(second)).toHaveCount(2);
  await expect(rows(page).filter({ hasText: "sleep" })).toHaveCount(1);
  const kept = await next(page, first);

  // An idle shell is ended. A Return just sent would count as running.
  await page.waitForTimeout(1100);
  await tmux(page, "x");
  await expect(shown(page)).toHaveCount(1);
  await expect(shown(second)).toHaveCount(1);
  await expect(rows(page)).toHaveCount(2);
  await next(page, kept);
});

test("tabs and sessions by keyboard, with names changed in place", async ({ page, context, host, faults }) => {
  const term = await shell(host, page, faults);
  const first = await id(page);
  const second = await context.newPage();
  await logIn(second, faults, await host.link());
  await page.bringToFront();
  const tabs = (on: Page) => on.getByRole("navigation", { name: "Tabs" }).getByRole("button");

  await tmux(page, "c");
  const tab = await next(page, first);
  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(second)).toHaveCount(2);
  await tmux(page, "0");
  await focusedIs(page, first);
  await tmux(page, "n");
  await focusedIs(page, tab);
  await tmux(page, "p");
  await focusedIs(page, first);
  await tmux(page, "l");
  await focusedIs(page, tab);

  await tmux(page, ",");
  const name = page.getByRole("textbox", { name: "Tab name" });
  await expect(name).toBeFocused();
  await page.keyboard.type("logs");
  await page.keyboard.press("Enter");
  await expect(tabs(second).nth(1)).toHaveText("1 logs");
  await focusedIs(page, tab);

  await page.keyboard.press("Shift+Alt+N");
  const other = await next(page, tab);
  await expect(rows(second)).toHaveCount(2);
  await tmux(page, "Shift+Digit4");
  await expect(page.getByRole("textbox", { name: "Session name" })).toBeFocused();
  await page.keyboard.type("build");
  await page.keyboard.press("Enter");
  await expect(rows(second).nth(1)).toContainText("build");
  await tmux(page, "Shift+Digit9");
  await focusedIs(page, tab);
  await tmux(page, "Shift+Digit0");
  await focusedIs(page, other);
  await tmux(page, "Shift+KeyL");
  await focusedIs(page, tab);

  // From the list the prefix works too, and the session leaves the window.
  await page.keyboard.press("Shift+Alt+S");
  await expect(page.locator(".row[aria-current]")).toBeFocused();
  await tmux(page, "d");
  await focusedIs(page, other);
  await expect(rows(page)).toHaveCount(2);

  // `&` closes the tab: an idle shell ends, and the session's other tab is left.
  await tmux(page, "Shift+Digit9");
  await focusedIs(page, tab);
  await tmux(page, "Shift+Digit7");
  await focusedIs(page, first);
  await expect(tabs(second)).toHaveCount(0);
  await term.enter("echo END-$((2+3))");
  await term.shows("END-5");
});

test("the prefix in the password field keeps both keys from it", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("read -rs -p 'Password: ' x; echo; echo got-${#x}");
  const field = page.locator(".slot:not([hidden]) input[type=password]");
  await expect(field).toBeFocused();
  await tmux(page, "q");
  await expect(field).toHaveValue("");
  await page.keyboard.type("abc");
  await expect(field).toHaveValue("abc");
  await page.keyboard.press("Enter");
  await term.shows("got-3");
  // The prefix twice is not the program's either, while the field has the keyboard.
  await term.enter("read -rs -p 'Again: ' x; echo; echo also-${#x}");
  await expect(field).toBeFocused();
  await tmux(page, "Control+b");
  await page.keyboard.type("abcd");
  await page.keyboard.press("Enter");
  await term.shows("also-4");
});
