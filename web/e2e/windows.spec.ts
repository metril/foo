// Panes and tabs in windows of their own, by the mouse and by the keys.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, Term, test, popup, reload, visit } from "./fixture.ts";

const SHOTS = join(import.meta.dirname, "../../build/web/shots");
mkdirSync(SHOTS, { recursive: true });

const panes = (page: Page) => page.locator(".slot:not([hidden]) .pane");
const pane = (page: Page, id: number) => page.locator(`.pane[data-pane="${id}"]`);
const rows = (page: Page) => page.locator(".sidebar .row");
const undock = (scope: Locator | Page) => scope.getByRole("button", { name: "Open in its own window" });
const dock = (page: Page) => page.getByRole("button", { name: "Dock back" });

async function tmux(page: Page, key: string): Promise<void> {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

/** The window that `act` opens, with its terminal live. */
async function opened(page: Page, act: () => Promise<unknown>): Promise<Page> {
  const window = await popup(page, act);
  await expect(window.locator(".slot:not([hidden]) .term.live").first()).toBeVisible();
  return window;
}

/** The keyboard is in a terminal, that of `id` if said. */
async function keyboard(page: Page, id?: number): Promise<void> {
  await expect(id ? pane(page, id).locator(".term textarea") : page.locator(".slot:not([hidden]) .term textarea:focus")).toBeFocused();
}

const nowhere = (page: Page) => page.evaluate(() => document.activeElement === document.body);

/** Two panes side by side, shown, the second with the keyboard. */
async function split(host: Host, page: Page, faults: Faults): Promise<[number, number]> {
  const first = await host.session();
  const second = await host.place({ to: { case: "beside", value: { pane: first } } });
  await logIn(page, faults, await host.web());
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await pane(page, second).locator("h2").click();
  await keyboard(page, second);
  return [first, second];
}

async function shot(page: Page, name: string, browserName: string): Promise<void> {
  if (browserName !== "chromium") return;
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: join(SHOTS, `undock-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "dark" });
}

test("gives a pane a window by the button, where it works as before, and takes it back", async ({ page, host, faults, browserName }) => {
  const [first, second] = await split(host, page, faults);
  const term = new Term(page);
  await term.enter("echo in-$((6*7))");
  await term.shows(/in-42/);
  const before = (await pane(page, first).boundingBox())!.width;
  await shot(page, "button", browserName);

  const own = await opened(page, () => undock(pane(page, second)).click());
  // The neighbour fills the space, with the keyboard, and nothing is left behind.
  await expect(panes(page)).toHaveCount(1);
  expect((await pane(page, first).boundingBox())!.width).toBeGreaterThan(before * 1.8);
  await keyboard(page, first);
  await expect(page.locator(".sidebar .row[data-key^=p]", { hasText: "own window" })).toHaveCount(1);
  await shot(page, "side", browserName);

  // Its window: the screen it had, no list, and the keyboard.
  await expect(own.locator(".sidebar")).toHaveCount(0);
  await expect(panes(own)).toHaveCount(1);
  await keyboard(own, second);
  const there = new Term(own);
  await there.shows(/in-42/);
  await own.setViewportSize({ width: 800, height: 500 });
  await expect.poll(async () => (await own.locator(".pane").boundingBox())!.width).toBeGreaterThan(700);
  await there.enter("stty size");
  await there.shows(/^\d\d 1\d\d$/m);
  await expect(own).toHaveTitle(/bash|shell/);
  await shot(own, "single", browserName);

  // A split made there stays there.
  await tmux(own, "%");
  await expect(panes(own)).toHaveCount(2);
  await expect(own.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await expect(panes(page)).toHaveCount(1);
  const third = Number(await own.locator(".pane.focused").getAttribute("data-pane"));
  expect(third).not.toBe(second);
  await keyboard(own, third);
  // Side by side in 800 px, "Dock back" leaves room for both splits.
  for (const id of [second, third]) {
    for (const name of ["Split right", "Split down", "Dock back"]) await expect(pane(own, id).getByRole("button", { name })).toBeVisible();
  }
  await shot(own, "single-split", browserName);
  await tmux(own, "ArrowLeft");
  await keyboard(own, second);
  await tmux(own, "o");
  await keyboard(own, third);
  await tmux(own, ";");
  await keyboard(own, second);
  await tmux(own, "z");
  await expect(panes(own)).toHaveCount(1);
  await tmux(own, "z");
  await expect(panes(own)).toHaveCount(2);
  const width = (await pane(own, second).boundingBox())!.width;
  await tmux(own, "Control+ArrowRight");
  await expect.poll(async () => (await pane(own, second).boundingBox())!.width).toBeGreaterThan(width);
  await tmux(own, "}");
  // Both sides at each look: either may still be where it was.
  const past = async () => (await pane(own, second).boundingBox())!.x - (await pane(own, third).boundingBox())!.x;
  await expect.poll(past).toBeGreaterThan(0);
  // What needs the list or other sessions is neither offered nor listed.
  for (const key of ["s", "w", "c", "(", "!"]) await tmux(own, key);
  await expect(own.locator("dialog")).toHaveCount(0);
  await expect(panes(own)).toHaveCount(2);
  await tmux(own, "?");
  await expect(own.locator("dialog.keys")).toContainText("Dock back");
  await expect(own.locator("dialog.keys")).not.toContainText(/New session|Go to|Next tab|session list/);
  await own.keyboard.press("Escape");
  await keyboard(own);
  // Closing one there keeps the window.
  await pane(own, third).getByRole("button", { name: "Close pane" }).click();
  await expect(panes(own)).toHaveCount(1);
  await keyboard(own, second);
  await expect(panes(page)).toHaveCount(1);

  // A small window keeps its button.
  await own.setViewportSize({ width: 480, height: 320 });
  await expect(dock(own)).toBeInViewport({ ratio: 1 });
  await shot(own, "small", browserName);

  // Typing meanwhile in the main page goes to its own pane.
  await term.enter("echo main-$((1+1))");
  await term.shows(/main-2/);

  // Reload: it is as it was, and stays out of the main page.
  await reload(own);
  await expect(own.locator(".term.live")).toHaveCount(1);
  await keyboard(own, second);
  await expect(panes(page)).toHaveCount(1);

  await own.close();
  await expect(panes(page)).toHaveCount(2);
  expect(await nowhere(page)).toBe(false);
  await term.shows(/in-42/);
});

test("goes and comes back by the keys, also as the only pane there is", async ({ page, host, faults }) => {
  const id = await host.session();
  await logIn(page, faults, await host.web());
  const term = new Term(page);
  await term.ready();
  const own = await opened(page, () => page.keyboard.press("Shift+Alt+O"));
  await expect(panes(page)).toHaveCount(0);
  await expect(rows(page)).toHaveText([/own window/]);
  await expect(rows(page)).toBeFocused();
  // Choosing it shows it nowhere twice, and moves no keyboard to nothing.
  await page.keyboard.press("Enter");
  await rows(page).click();
  await expect(panes(page)).toHaveCount(0);
  expect(await nowhere(page)).toBe(false);
  await page.keyboard.press("Shift+Alt+K");
  await page.keyboard.press("Enter");
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(panes(page)).toHaveCount(0);
  expect(await nowhere(page)).toBe(false);

  // The window goes on the key's press.
  await own.keyboard.press("Shift+Alt+O").catch(() => {});
  await expect.poll(() => own.isClosed()).toBe(true);
  await expect(panes(page)).toHaveCount(1);
  expect(await nowhere(page)).toBe(false);

  // From the row's menu, and back from it.
  await rows(page).click({ button: "right" });
  await page.keyboard.press("Escape");
  const again = await opened(page, async () => {
    await pane(page, id).locator("header h2").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open in its own window" }).click();
  });
  await rows(page).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Dock back" }).click();
  await expect.poll(() => again.isClosed()).toBe(true);
  await expect(panes(page)).toHaveCount(1);
  expect(await nowhere(page)).toBe(false);

  // A program that ends takes its window with it.
  const last = await opened(page, () => undock(page).click());
  await keyboard(last, id);
  await last.keyboard.type("exit");
  await last.keyboard.press("Enter").catch(() => {});
  await expect.poll(() => last.isClosed()).toBe(true);
  await expect(rows(page)).toHaveCount(0);
});

test("takes a tab, and marks it on a bar and on the strip", async ({ page, host, faults, browserName }) => {
  const first = await host.session();
  await host.place({ to: { case: "session", value: first } });
  await host.session();
  await page.addInitScript(() => localStorage.setItem("foo.list", JSON.stringify({ side: "top" })));
  await logIn(page, faults, await host.web());
  await expect(page.locator(".tabs button")).toHaveCount(2);
  const own = await opened(page, async () => {
    await page.locator(".tabs button").nth(1).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open in its own window" }).click();
  });
  await expect(page.locator(".tabs button").nth(1)).toHaveAttribute("title", "own window");
  await expect(panes(page)).toHaveCount(1);
  expect(await nowhere(page)).toBe(false);
  // The next tab is passed over: there is none other here.
  await tmux(page, "n");
  await expect(panes(page)).toHaveCount(1);
  await expect(page.locator(".tabs button").first()).toHaveAttribute("aria-current", "true");
  await own.close();
  await expect(page.locator(".tabs button").nth(1)).not.toHaveAttribute("title", "own window");

  // A session wholly elsewhere says so on the bar.
  await page.locator(".bar .row").nth(1).click();
  const other = await opened(page, () => page.keyboard.press("Shift+Alt+O"));
  const row = page.locator(".bar .row").nth(1);
  await expect(row).toHaveAttribute("title", /own window/);
  await expect(row.locator(".away")).toBeVisible();
  await shot(page, "bar", browserName);
  await other.close();
  await expect(row.locator(".away")).toHaveCount(0);
});

test("keeps open windows out after the main page reloads, and reopens the rest", async ({ page, context, host, faults, browserName }) => {
  const [first, second] = await split(host, page, faults);
  const url = page.url();
  const a = await opened(page, () => undock(pane(page, second)).click());
  const b = await opened(page, () => undock(pane(page, first)).click());
  await expect(panes(page)).toHaveCount(0);
  await page.goto("about:blank");
  await b.close();
  await visit(page, url);
  const reopen = page.getByRole("button", { name: "Reopen windows" });
  await expect(reopen).toBeVisible();
  await expect(panes(page)).toHaveCount(1);
  await expect(pane(page, first)).toBeVisible();
  await expect(a.locator(".term.live")).toHaveCount(1);
  await shot(page, "reopen", browserName);
  // The window still open is found by its name, and no empty one is left.
  const pages = context.pages().length;
  await page.locator(".sidebar .row[data-key^=p]", { hasText: "own window" }).first().click();
  await expect.poll(() => context.pages().filter((p) => !p.isClosed()).length).toBe(pages);
  expect(await nowhere(page)).toBe(false);
  const again = await opened(page, () => reopen.click());
  await keyboard(again, first);
  await expect(reopen).toHaveCount(0);
  await expect(panes(page)).toHaveCount(0);
  expect(await nowhere(page)).toBe(false);

  // Dismissed, it is gone for good.
  await page.goto("about:blank");
  await again.close();
  await visit(page, url);
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(reopen).toHaveCount(0);
  await reload(page);
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(1);
  await expect(reopen).toHaveCount(0);
});

test("moves nothing when the window is blocked", async ({ page, host, faults, browserName }) => {
  const [, second] = await split(host, page, faults);
  await page.evaluate(() => void (window.open = () => null));
  const box = await pane(page, second).boundingBox();
  await undock(pane(page, second)).click();
  await expect(pane(page, second).locator(".mode")).toHaveText("Your browser blocked the window.");
  await shot(page, "blocked", browserName);
  expect(await pane(page, second).boundingBox()).toEqual(box);
  await keyboard(page, second);
  await expect(pane(page, second).locator(".mode")).toHaveText("", { timeout: 8_000 });
});

test("does not hand the keyboard to a pane that asks for a password", async ({ page, host, faults }) => {
  const [first, second] = await split(host, page, faults);
  const term = new Term(page);
  await pane(page, first).locator("h2").click();
  await keyboard(page, first);
  await page.keyboard.type("sudo -k; sudo true\r");
  await expect(pane(page, first).locator("input[type=password]")).toBeVisible();
  await pane(page, second).locator("h2").click();
  await keyboard(page, second);
  const own = await opened(page, () => undock(pane(page, second)).click());
  await expect(pane(page, first)).toBeFocused();
  await page.keyboard.type("stray");
  await expect(pane(page, first).locator("input[type=password]")).toHaveValue("");
  await own.close();
  await expect(panes(page)).toHaveCount(2);
  expect(await term.text()).not.toContain("stray");
});

test("is hidden in a second main page, and logged out with it", async ({ page, context, host, faults }) => {
  const [, second] = await split(host, page, faults);
  const own = await opened(page, () => undock(pane(page, second)).click());
  const other = await context.newPage();
  await visit(other, page.url());
  await expect(other.locator(".slot:not([hidden]) .term.live")).toHaveCount(1);
  await expect(pane(other, second)).toHaveCount(0);

  await page.locator(".sidebar .host").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Log out" }).click();
  for (const at of [page, other, own]) await expect(at.locator("main.card")).toBeVisible();
  // Logged in again in one, all are.
  await visit(page, await host.link());
  await expect(own.locator(".term.live")).toHaveCount(1);
  await expect(other.locator(".sidebar")).toBeVisible();
});

test("asks for a login at an address typed by hand, and says of a pane that has closed", async ({ page, host, faults }) => {
  const id = await host.session();
  const url = new URL(await host.web());
  faults.hosts.add(url.host);
  await visit(page, `${url.origin}/#pane=${id}`);
  await expect(page.locator("main.card")).toBeVisible();
  await page.goto("about:blank");
  await visit(page, `${url.origin}/#pane=${id}&${url.hash.slice(1)}`);
  await new Term(page).ready();
  expect(new URL(page.url()).hash).toBe(`#pane=${id}`);
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await page.goto("about:blank");
  await visit(page, `${url.origin}/#pane=99`);
  await expect(page.locator(".status")).toHaveText("That pane has closed.");
});

test("finds a closed window where the browser has no locks", async ({ page, context, host, faults }) => {
  await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  const [, second] = await split(host, page, faults);
  const own = await opened(page, () => undock(pane(page, second)).click());
  await expect(panes(page)).toHaveCount(1);
  await reload(page);
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(1);
  await own.close();
  // A window closed so says nothing; coming back to the page asks.
  await page.evaluate(() => void dispatchEvent(new Event("focus")));
  await expect(panes(page)).toHaveCount(2);
});


test("never draws in the main page what is split off in a pane's window, nor resizes the neighbour", async ({ page, host, faults }) => {
  const [first, second] = await split(host, page, faults);
  const own = await opened(page, () => undock(pane(page, second)).click());
  await expect(panes(page)).toHaveCount(1);
  await pane(page, first).locator("h2").click();
  await keyboard(page, first);
  const term = new Term(page);
  await term.enter("trap 'echo re$((1))sized' WINCH; echo set-$((1+1))");
  await term.shows(/set-2/);
  await page.evaluate(() => {
    const seen = ((window as unknown as { seen: Set<string> }).seen = new Set<string>());
    const look = () => document.querySelectorAll<HTMLElement>(".pane[data-pane]").forEach((p) => seen.add(p.dataset.pane!));
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true });
    look();
  });

  for (const [count, key] of [[2, "%"], [3, '"']] as const) {
    await tmux(own, key);
    await expect(own.locator(".slot:not([hidden]) .term.live")).toHaveCount(count);
  }
  await term.enter("echo end-$((2+1))");
  await term.shows(/end-3/);
  expect(await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen])).toEqual([String(first)]);
  expect(await term.text()).not.toContain("re1sized");
});

test("gives a second window of a pane the keyboard when it takes the pane over", async ({ page, context, host, faults }) => {
  const [, second] = await split(host, page, faults);
  const own = await opened(page, () => undock(pane(page, second)).click());
  const again = await context.newPage();
  await visit(again, own.url());
  await expect(again.locator(".status")).toHaveText("It is open in another window.");
  await own.close();
  await keyboard(again, second);
});

test("shows a pane again where it was by \"Dock back\", and leaves the view when its window is closed", async ({ page, host, faults }) => {
  const [first, second] = await split(host, page, faults);
  const other = await host.session();
  const away = async () => {
    const own = await opened(page, () => undock(pane(page, second)).click());
    await rows(page).last().click();
    await expect(pane(page, other)).toBeVisible();
    await expect(pane(page, first)).toBeHidden();
    return own;
  };

  const back = await away();
  // Firefox: the window may be gone before the click has returned.
  await dock(back).click().catch(() => expect(back.isClosed()).toBe(true));
  await expect(pane(page, second)).toBeVisible();
  await keyboard(page, second);

  const own = await away();
  await own.close();
  await page.evaluate(() => void dispatchEvent(new Event("focus")));
  await expect(page.locator(".sidebar .row", { hasText: "own window" })).toHaveCount(0);
  await expect(pane(page, other)).toBeVisible();
  await expect(pane(page, first)).toBeHidden();
});

/**
 * Undocks `id` into a window that loads only when `arrive` is called. It is
 * opened by hand then, as Firefox gives a page with a popup of its own in front
 * no element the keyboard that a script asks for.
 */
async function late(page: Page, id: number): Promise<{ arrive(): Promise<Page> }> {
  await page.evaluate(() => {
    window.open = (url) => {
      (window as unknown as { asked: string }).asked = String(url);
      return { closed: false, location: { href: String(url) }, focus: () => {}, close: () => {} } as unknown as Window;
    };
  });
  await undock(pane(page, id)).click();
  await expect(panes(page)).toHaveCount(1);
  const url = new URL(await page.evaluate(() => (window as unknown as { asked: string }).asked), page.url()).href;
  // Longer than a window is waited for.
  await page.clock.fastForward(16_000);
  await expect(panes(page)).toHaveCount(2);
  return {
    async arrive() {
      const own = await page.context().newPage();
      await visit(own, url);
      return own;
    },
  };
}

for (const how of ["the keyboard leaves its pane", "\"Show it here\" is pressed"] as const) {
  test(`makes a window that comes late wait until ${how}, with nothing typed elsewhere`, async ({ page, host, faults }) => {
    await page.clock.install();
    const [first, second] = await split(host, page, faults);
    const { arrive } = await late(page, second);
    await pane(page, second).locator("h2").click();
    await keyboard(page, second);
    await page.keyboard.type("echo to-");
    const own = await arrive();
    await expect(own.getByRole("status")).toHaveText("It is open in another window.");
    await expect(own.getByRole("button", { name: "Show it here" })).toBeFocused();
    await page.keyboard.type("its-$((1+1))\r");
    await expect(panes(page)).toHaveCount(2);
    await expect(pane(page, second).locator(".xterm-rows")).toContainText("to-its-2");
    await keyboard(page, second);

    if (how.startsWith("the")) {
      await pane(page, first).locator("h2").click();
    }
    else {
      await page.keyboard.type("echo cut-");
      await own.getByRole("button", { name: "Show it here" }).click();
    }
    await expect(panes(page)).toHaveCount(1);
    await expect(own.locator(".term.live")).toHaveCount(1);
    if (how.startsWith("the")) return keyboard(page, first);
    // Taken from under the typing: the neighbour's card has the keyboard, not its program.
    await expect(pane(page, first)).toBeFocused();
    await page.keyboard.type("stray\r");
    await expect(pane(page, first).locator(".xterm-rows")).not.toContainText("stray");
  });
}

test("puts the keyboard on a card when a pane typed in is taken by another page or ended from elsewhere", async ({ page, context, host, faults }) => {
  const [first, second] = await split(host, page, faults);
  const other = await context.newPage();
  await visit(other, page.url());
  await expect(other.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await pane(page, second).locator("h2").click();
  await keyboard(page, second);
  const own = await opened(other, () => undock(pane(other, second)).click());
  await expect(panes(page)).toHaveCount(1);
  await expect(pane(page, first)).toBeFocused();
  await page.keyboard.type("stray\r");
  await expect(pane(page, first).locator(".xterm-rows")).not.toContainText("stray");

  await own.close();
  await page.evaluate(() => void dispatchEvent(new Event("focus")));
  await expect(panes(page)).toHaveCount(2);
  await pane(page, second).locator("h2").click();
  await keyboard(page, second);
  await page.keyboard.type("half a li");
  await pane(other, second).getByRole("button", { name: "Close pane" }).click();
  await expect(panes(page)).toHaveCount(1);
  await expect(pane(page, first)).toBeFocused();
});

/**
 * With the keyboard on the card of `id`, as its neighbour went by itself: ordinary
 * keys lead into a terminal, and typing that runs on does not.
 */
async function leadsIn(page: Page, id: number): Promise<void> {
  const card = pane(page, id);
  const terminal = card.locator(".term textarea");
  await expect(card).toBeFocused();
  await expect(card.locator(".mode")).toHaveText("Return to type here");
  await page.keyboard.type("stray\r");
  await expect(card).toBeFocused();
  await page.waitForTimeout(1_100);
  // Held down: it enters, and neither it nor its repeats are typed there.
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(terminal).toBeFocused();
  await expect(card.locator(".mode")).toHaveText("");
  await page.keyboard.type("echo end-$((1+1))\r");
  await expect(card.locator(".xterm-rows")).toContainText("end-2");
  const rows = await card.locator(".xterm-rows > div").allInnerTexts();
  expect(rows.filter((row) => row.trim() === "$")).toHaveLength(1);
  await expect(card.locator(".xterm-rows")).not.toContainText("stray");

  // With one pane, its own; with more, the one the key leads to.
  for (const key of ["o", ";", "ArrowLeft"]) {
    await card.focus();
    await expect(card).toBeFocused();
    await tmux(page, key);
    await keyboard(page);
  }
}

/** The pane that has the keyboard, once the one typed in has ended by itself. */
async function ended(page: Page, left: number): Promise<number> {
  await page.keyboard.type("sleep 2.5; exit\r");
  await expect(panes(page)).toHaveCount(left);
  return Number(await page.locator(".slot:not([hidden]) .pane.focused").getAttribute("data-pane"));
}

for (const left of [1, 2]) {
  test(`leads from a card back into a terminal, with ${left} left`, async ({ page, host, faults }) => {
    const [first, second] = await split(host, page, faults);
    if (left === 2) {
      await host.place({ to: { case: "beside", value: { pane: first } } });
      await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(3);
    }
    await keyboard(page, second);
    const id = await ended(page, left);
    // The picker takes the keyboard and gives it back to the card, which says so again.
    await tmux(page, "w");
    await expect(page.locator("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog")).toHaveCount(0);
    await leadsIn(page, id);
  });
}

test("leads from a card back into a terminal in a window of its own", async ({ page, host, faults }) => {
  const [, second] = await split(host, page, faults);
  const own = await opened(page, () => undock(pane(page, second)).click());
  await keyboard(own, second);
  await tmux(own, "%");
  await expect(own.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await keyboard(own, Number(await own.locator(".pane.focused").getAttribute("data-pane")));
  await leadsIn(own, await ended(own, 1));
});

test("types nothing at a neighbour when another client ends the editor typed in", async ({ page, host, faults }) => {
  const [first, second] = await split(host, page, faults);
  await page.keyboard.type("vim -u NONE -N -n notes\r");
  await expect(pane(page, second).locator(".xterm-rows")).toContainText("~");
  await page.keyboard.press("i");
  // Without a pause, and no key that could have asked vim to end.
  const typing = page.keyboard.type("touch stray; ".repeat(30), { delay: 10 });
  await expect(pane(page, second).locator(".xterm-rows")).toContainText("touch stray;");
  await host.kill(second);
  await typing;
  await expect(panes(page)).toHaveCount(1);
  await expect(pane(page, first)).toBeFocused();
  await expect(pane(page, first).locator(".xterm-rows")).not.toContainText("stray");
});

for (const [how, command, keys] of [
  ["q in htop", "htop -d 255", ["q"]],
  ["ZZ in vim", "vim -u NONE -N -n notes", ["Z", "Z"]],
  [":wq in vim", "vim -u NONE -N -n notes", [":", "w", "q", "Enter"]],
] as const) {
  test(`gives the neighbour's terminal the keyboard after ${how}`, async ({ page, host, faults }) => {
    host.write("notes", "kept\n");
    const [first, second] = await split(host, page, faults);
    // The program is the pane's own, so that the pane ends with it.
    await page.keyboard.type(`exec ${command}\r`);
    await expect(pane(page, second).locator(".xterm-rows")).toContainText(command.startsWith("htop") ? "Load average" : "kept");
    for (const key of keys) await page.keyboard.press(key);
    await expect(panes(page)).toHaveCount(1);
    await keyboard(page, first);
  });
}
