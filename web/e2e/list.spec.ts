// The list on every side: how it is laid out, and what the keyboard and the
// pointer do in it, as a second page sees it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, type Host, logIn, test, Wire, reload } from "./fixture.ts";

const SHOTS = join(import.meta.dirname, "../../build/web/shots");
const SIDES = ["left", "right", "top", "bottom"] as const;
const FOO = join(import.meta.dirname, "../../build/dist/foo");

/** Sessions of every state; the first has two panes. */
async function fill(host: Host, count: number): Promise<number[]> {
  // Reported once `sleep` is in front: the host forgets what an agent said when a shell is.
  const report = (what: string) => ["--", "sh", "-c", `{ sleep 1; ${FOO} agent ${what}; } & exec sleep 600`];
  const made: { name: string; args: string[] }[] = [
    { name: "api", args: [] },
    { name: "Add currency field", args: report("waiting") },
    { name: "Nightly build", args: report("done") },
    { name: "Queue worker", args: report("working") },
    { name: "تقرير المبيعات الشهري الطويل جدا", args: [] },
    { name: "🚀 release notes for the next version, and the one after it", args: [] },
  ].slice(0, count);
  while (made.length < count) made.push({ name: `worker ${made.length + 1}`, args: [] });
  const ids: number[] = [];
  // `--json` before the command, which takes all that follows `--`.
  for (const { args } of made) ids.push((JSON.parse(await host.run(["new", "--json", ...args])) as { pane: number }).pane);
  await Promise.all(made.map(({ name }, i) => host.rename(ids[i]!, name)));
  await host.place({ to: { case: "beside", value: { pane: ids[0]! } } });
  return ids;
}

const rows = (page: Page) => page.locator(".sidebar .row[data-session]");
/** The panes on screen, and the keyboard in the focused one. */
async function ready(page: Page): Promise<void> {
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await expect(page.locator(".pane.focused textarea")).toBeFocused();
}
const names = (page: Page) => rows(page).locator(".name").allTextContents();

async function choose(page: Page, prefs: object): Promise<void> {
  await page.evaluate((prefs) => localStorage.setItem("foo.list", JSON.stringify(prefs)), prefs);
  await reload(page);
  await expect(page.locator(".slot:not([hidden]) .term.live").first()).toBeVisible();
}

/** Nothing spills out of the window, the list, or onto what is beside it. */
async function sound(page: Page, side: string): Promise<void> {
  const faults = await page.evaluate((side) => {
    const faults: string[] = [];
    const box = (el: Element) => el.getBoundingClientRect();
    const list = box(document.querySelector(".sidebar")!);
    const main = box(document.querySelector(".window > main")!);
    const doc = document.documentElement;
    if (doc.scrollWidth > innerWidth || doc.scrollHeight > innerHeight) faults.push("the page scrolls");
    const apart = { left: list.right <= main.left, right: list.left >= main.right, top: list.bottom <= main.top, bottom: list.top >= main.bottom };
    if (!apart[side as keyof typeof apart]) faults.push("the list lies on the panes");
    if ((side === "left" || side === "right") && list.width > innerWidth / 2 + 1) faults.push("the list is more than half");
    if (main.width < 200 || main.height < 150) faults.push(`no room for the panes: ${main.width}x${main.height}`);
    const strip = document.querySelector(".strip");
    const within = box(strip ?? document.querySelector(".rows")!);
    const seen = [...document.querySelectorAll(".sidebar [role=treeitem]")]
      .map((el) => ({ el, r: box(el) }))
      // What has wrapped or scrolled out of sight.
      .filter(({ el, r }) => (el.closest(".strip, .rows") ? r.top >= within.top - 1 && r.bottom <= within.bottom + 1 : true));
    for (const { el, r } of seen) {
      if (r.left < list.left - 1 || r.right > list.right + 1) faults.push(`${el.textContent} is cut by the list's side`);
    }
    for (const [i, a] of seen.entries()) {
      for (const b of seen.slice(i + 1)) {
        // The host stays over what scrolls under it.
        if (a.el.matches(".rows .host")) continue;
        if (a.r.left < b.r.right - 1 && b.r.left < a.r.right - 1 && a.r.top < b.r.bottom - 1 && b.r.top < a.r.bottom - 1) {
          faults.push(`${a.el.textContent} overlaps ${b.el.textContent}`);
        }
      }
    }
    return faults;
  }, side);
  expect(faults, side).toEqual([]);
}

for (const count of [3, 60]) {
  test(`is sound on every side with ${count} sessions`, async ({ page, host, faults, browserName }) => {
    test.slow();
    await fill(host, Math.max(count, 3));
    await logIn(page, faults, await host.web());
    for (const [width, height] of [[1280, 800], [480, 320]] as const) {
      await page.setViewportSize({ width, height });
      for (const side of SIDES) {
        await choose(page, { side });
        // Its agents have reported.
        if (count > 3) await expect(page.locator(".sidebar .row.working")).toHaveCount(1);
        await expect(page.locator(".sidebar .row.needs")).toHaveCount(1);
        await expect(page.locator(".sidebar .row.done")).toHaveCount(1);
        for (const scheme of ["dark", "light"] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await sound(page, side);
          if (browserName === "chromium") await page.screenshot({ path: join(SHOTS, `list-${count}-${side}-${width}-${scheme}.png`) });
        }
      }
    }
  });
}

test("renames and reorders by keyboard, and a second page follows", async ({ page, context, host, faults }) => {
  await fill(host, 3);
  await logIn(page, faults, await host.web());
  await ready(page);
  const second = await context.newPage();
  await logIn(second, faults, await host.link());
  await expect(rows(second)).toHaveCount(3);
  await page.bringToFront();

  await page.keyboard.press("Shift+Alt+S");
  await expect(rows(page).first()).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("F2");
  const field = page.locator(".sidebar input.rename");
  await expect(field).toBeFocused();
  await page.keyboard.type("release");
  await page.keyboard.press("Enter");
  await expect(rows(page).last()).toBeFocused();
  await expect.poll(() => names(second)).toEqual(["api", "Add currency field", "release"]);

  // Moved up twice, it keeps the keyboard.
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => names(second)).toEqual(["api", "release", "Add currency field"]);
  await expect(rows(page).nth(1)).toBeFocused();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => names(second)).toEqual(["release", "api", "Add currency field"]);
  await expect(rows(page).first()).toBeFocused();
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => names(page)).toEqual(["api", "release", "Add currency field"]);
  await expect(rows(page).nth(1)).toBeFocused();

  // A name being typed stays while another reorders the list.
  await page.keyboard.press("F2");
  await page.keyboard.type("half");
  await second.bringToFront();
  await second.keyboard.press("Shift+Alt+S");
  await second.keyboard.press("Home");
  await second.keyboard.press("ArrowDown");
  await second.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => names(second)).toEqual(["release", "api", "Add currency field"]);
  await page.bringToFront();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("half");
  await page.keyboard.press("Escape");

  // Double-click renames too: the row it began on, though the first click folds
  // the panes of the session above it. The field takes no more room than the row.
  const third = rows(page).nth(2);
  /** The row's size and its icon's place in it: the row itself may move once the panes fold. */
  // Both in one look: the panes fold as soon as the double-click's time is up.
  const shape = (row: Locator) =>
    row.evaluate((el) => {
      const [box, icon] = [el.getBoundingClientRect(), el.querySelector("svg")!.getBoundingClientRect()];
      return [box.x, box.width, box.height, icon.x - box.x, icon.y - box.y];
    });
  const was = await shape(third);
  await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(2);
  await third.dblclick();
  await expect(field).toBeFocused();
  expect(await shape(page.locator(".sidebar [data-key]").filter({ has: page.locator("input.rename") }))).toEqual(was);
  await page.keyboard.type("docs");
  await page.keyboard.press("Enter");
  await expect.poll(() => names(second)).toEqual(["release", "api", "docs"]);
  await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(0);
});

test("draws the dragged line where another client's new order leaves the pointer", async ({ page, host, faults }) => {
  const ids = await fill(host, 3);
  await logIn(page, faults, await host.web());
  await ready(page);
  await expect(rows(page)).toHaveCount(3);
  const [from, to] = [(await rows(page).last().boundingBox())!, (await rows(page).first().boundingBox())!];
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 40, to.y + 4, { steps: 5 });
  await expect(rows(page).first()).toHaveClass(/line-before/);
  await host.order(ids[1]!, 0);
  await expect.poll(() => names(page)).toEqual(["Add currency field", "api", "Nightly build"]);
  await page.mouse.move(to.x + 41, to.y + 4);
  await expect(rows(page).first()).toHaveClass(/line-before/);
  await expect(page.locator(".sidebar [class*=line-]")).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(() => names(page)).toEqual(["Nightly build", "Add currency field", "api"]);
});

test("scrolls a long list while a row is dragged at its edge", async ({ page, host, faults }) => {
  await fill(host, 30);
  await logIn(page, faults, await host.web());
  await page.setViewportSize({ width: 900, height: 400 });
  await choose(page, { idle: true });
  await expect(rows(page)).toHaveCount(30);
  const list = page.locator(".sidebar .rows");
  const from = (await rows(page).nth(1).boundingBox())!;
  const box = (await list.boundingBox())!;
  const top = () => list.evaluate((el) => el.scrollTop);
  await page.mouse.move(from.x + 40, from.y + from.height / 2);
  await page.mouse.down();
  // Held still at the bottom edge.
  await page.mouse.move(from.x + 40, box.y + box.height - 6, { steps: 4 });
  await expect.poll(top).toBeGreaterThan(300);
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("shows renaming, and shells that read the same, on a side and on a bar", async ({ page, host, faults, browserName }) => {
  const FOLDERS = ["api", "web", "a-folder-with-a-rather-long-name-of-its-own"];
  for (const name of FOLDERS) mkdirSync(join(host.dir, "home", name));
  for (const name of FOLDERS) await host.run(["new", "--cwd", join(host.dir, "home", name)]);
  await host.run(["new"]);
  await logIn(page, faults, await host.web());
  for (const side of ["left", "top"] as const) {
    await choose(page, { side });
    await expect(rows(page).locator(".folder")).toHaveText([...FOLDERS, "~"]);
    await sound(page, side);
    const shot = async (what: string) => {
      for (const scheme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        if (browserName === "chromium") await page.screenshot({ path: join(SHOTS, `${what}-${scheme}.png`) });
      }
    };
    await shot(`same-${side}`);
    const first = (await rows(page).first().locator(".name").boundingBox())!;
    await page.keyboard.press("Shift+Alt+S");
    await page.keyboard.press("F2");
    await expect(page.locator(".sidebar input.rename")).toBeFocused();
    /** Of the field: the room after the icon, where its text begins, and whether it holds 12 characters. */
    const field = await page.locator(".sidebar input.rename").evaluate((input) => {
      const style = getComputedStyle(input);
      const box = input.getBoundingClientRect();
      const ch = input.parentElement!.appendChild(document.createElement("span"));
      ch.style.cssText = `position:absolute;width:12ch;font:${style.font}`;
      const wide = ch.getBoundingClientRect().width;
      ch.remove();
      return {
        room: box.x - input.previousElementSibling!.getBoundingClientRect().right,
        text: box.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
        holds: box.width >= wide,
      };
    });
    expect(field.room).toBeGreaterThanOrEqual(2);
    // Where the name's was.
    expect(Math.abs(field.text - first.x)).toBeLessThan(1);
    expect(field.holds).toBe(true);
    await shot(side === "left" ? "rename" : `rename-${side}`);
    await page.keyboard.press("Escape");
  }
  // On the bar, nothing beside an entry wide enough for the field moves as it
  // is renamed, nor beside any whose folder changes.
  const after = await rows(page).nth(3).boundingBox();
  await rows(page).nth(2).focus();
  await page.keyboard.press("F2");
  await expect(page.locator(".sidebar input.rename")).toBeFocused();
  expect(await rows(page).nth(2).boundingBox()).toEqual(after);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const next = await rows(page).nth(1).boundingBox();
  await page.locator(".pane.focused textarea").focus();
  await page.keyboard.type("cd ../a-folder*\n");
  await expect(rows(page).first().locator(".folder")).toHaveText(FOLDERS[2]!);
  expect(await rows(page).nth(1).boundingBox()).toEqual(next);
});

/** Safari moves a row by taking it out, which loses it the keyboard. */
for (const moves of [true, false]) {
  test(`keeps the keyboard, and a name being typed, in any order another client makes${moves ? "" : ", without moveBefore"}`, async ({ page, host, faults }) => {
    if (!moves) await page.addInitScript(() => delete (Element.prototype as { moveBefore?: unknown }).moveBefore);
    const ids = await fill(host, 3);
    await logIn(page, faults, await host.web());
    await ready(page);
    await page.keyboard.press("Shift+Alt+S");
    await page.keyboard.press("ArrowDown");
    // Past the two panes of the first: the second session's row.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const mine = page.locator(`.sidebar .row[data-session="${ids[1]}"]`);
    await expect(mine).toBeFocused();
    /** Each move, of the row itself and of the others round it. */
    const orders = [[ids[1]!, 0], [ids[1]!, 2], [ids[0]!, 2], [ids[2]!, 0], [ids[1]!, 1]] as const;
    const order = [...ids];
    const move = async (session: number, index: number) => {
      order.splice(order.indexOf(session), 1);
      order.splice(index, 0, session);
      await host.order(session, index);
      await expect.poll(async () => (await rows(page).evaluateAll((all) => all.map((row) => Number((row as HTMLElement).dataset.session)))).join())
        .toBe(order.filter((id) => id !== naming).join());
    };
    let naming = 0;
    for (const [session, index] of orders) {
      await move(session, index);
      await expect(mine).toBeFocused();
    }
    await page.keyboard.press("F2");
    await page.keyboard.type("half");
    naming = ids[1]!;
    for (const [session, index] of orders) {
      await move(session, index);
      await expect(page.locator(".sidebar input.rename")).toBeFocused();
    }
    await expect(page.locator(".sidebar input.rename")).toHaveValue("half");
  });
}

test("drags a row to where the line shows, and Escape cancels", async ({ page, host, faults }) => {
  await fill(host, 3);
  await logIn(page, faults, await host.web());
  await ready(page);
  for (const side of ["left", "top"] as const) {
    await choose(page, { side });
    const before = await names(page);
    const [from, to] = [(await rows(page).last().boundingBox())!, (await rows(page).first().boundingBox())!];
    const drag = async () => {
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + 4, to.y + 4, { steps: 5 });
      await expect(rows(page).first()).toHaveClass(/line-before/);
    };
    await drag();
    await page.keyboard.press("Escape");
    await expect(page.locator(".sidebar [class*=line-]")).toHaveCount(0);
    await page.mouse.up();
    expect(await names(page)).toEqual(before);
    await drag();
    await page.mouse.up();
    await expect.poll(() => names(page)).toEqual([before[2], before[0], before[1]]);
  }
});

test("keeps the side and the width, resizes the panes once, and hides and comes back", async ({ page, host, faults }) => {
  await fill(host, 3);
  const wire = new Wire(page);
  await logIn(page, faults, await host.web());
  await ready(page);
  await wire.quiet();
  // Each size the focused pane takes, starting with the one it has.
  await page.evaluate(() => {
    const sizes: string[] = ((window as unknown as { sizes: string[] }).sizes = []);
    new ResizeObserver(([entry]) => sizes.push(`${entry!.contentRect.width}x${entry!.contentRect.height}`)).observe(document.querySelector(".pane.focused")!);
  });
  await page.locator(".sidebar .rows").click({ button: "right", position: { x: 20, y: 400 } });
  await page.getByRole("menuitem", { name: "Sessions on" }).click();
  await page.getByRole("menuitemradio", { name: "Bottom" }).click();
  await expect(page.locator(".sidebar.bar.bottom")).toBeVisible();
  await wire.quiet();
  expect(await page.evaluate(() => (window as unknown as { sizes: string[] }).sizes)).toHaveLength(2);
  await reload(page);
  await ready(page);
  await expect(page.locator(".sidebar.bar.bottom")).toBeVisible();

  // The width, by keyboard, and kept.
  await choose(page, { side: "left" });
  await page.locator(".sizer").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await reload(page);
  await ready(page);
  expect((await page.locator(".sidebar").boundingBox())!.width).toBe(316);

  await page.keyboard.press("Control+Shift+Slash");
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await reload(page);
  await ready(page);
  await expect(page.locator(".sidebar")).toHaveCount(0);
  const wide = (await page.locator(".window > main").boundingBox())!;
  await page.keyboard.press("Shift+Alt+S");
  await expect(page.locator(".sidebar.over .row[aria-current]")).toBeFocused();
  // Over the panes, which keep their size.
  expect((await page.locator(".window > main").boundingBox())!.width).toBe(wide.width);
  await page.keyboard.press("Enter");
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await ready(page);
  await page.keyboard.press("Control+Shift+Slash");
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.keyboard.press("Control+Shift+Digit2");
  await expect(rows(page).nth(1)).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".pane.focused textarea")).toBeFocused();
});

test("takes a press that is down when a double-click's time ends", async ({ page, host, faults }) => {
  const ids = await fill(host, 4);
  await logIn(page, faults, await host.web());
  await ready(page);
  const row = (i: number) => page.locator(`.sidebar .row[data-session="${ids[i]}"]`);
  await row(1).click();
  await row(0).click();
  await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(2);
  // Past the time of the clicks above, then one that is held across its own.
  await page.waitForTimeout(600);
  await row(1).click();
  const box = (await row(3).boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  // Down at once, well before the 500 ms of that click are up, and let go well
  // after them: a busy machine moves neither across.
  await page.mouse.down();
  await page.waitForTimeout(800);
  await page.mouse.up();
  await expect(row(3)).toHaveAttribute("aria-current", "true");
});

test.describe("by touch", () => {
  test.use({ hasTouch: true });

  test("takes a press that is down when a double-click's time ends", async ({ page, context, host, faults, browserName }) => {
    test.skip(browserName !== "chromium", "only Chromium can be given a touch that lasts");
    const ids = await fill(host, 4);
    await logIn(page, faults, await host.web());
    await ready(page);
    const row = (i: number) => page.locator(`.sidebar .row[data-session="${ids[i]}"]`);
    const touch = await context.newCDPSession(page);
    await row(1).tap();
    await row(0).tap();
    await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(2);
    await page.waitForTimeout(600);
    // Where it is while the click before still holds the rows.
    const box = (await row(3).boundingBox())!;
    await row(1).tap();
    await page.waitForTimeout(300);
    await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(2);
    // Down before the 500 ms are up, and let go after; shorter than a long press.
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] });
    await page.waitForTimeout(350);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(row(3)).toHaveAttribute("aria-current", "true");
  });

  // The release can come just before that time is up, and the click just after.
  test("takes a short tap that a double-click's time ends in", async ({ page, context, host, faults, browserName }) => {
    test.skip(browserName !== "chromium", "only Chromium can be given a touch that lasts");
    test.slow();
    const ids = await fill(host, 4);
    await logIn(page, faults, await host.web());
    await ready(page);
    const row = (i: number) => page.locator(`.sidebar .row[data-session="${ids[i]}"]`);
    const touch = await context.newCDPSession(page);
    await page.evaluate(() => addEventListener("pointerdown", (e) => (document.body.dataset.pressed = (e.target as Element).closest<HTMLElement>("[data-session]")?.dataset.session), true));
    // Sixty ms down, across the 500 ms from every side.
    let taken = 0;
    for (let wait = 390; wait <= 480; wait += 3) {
      await row(0).tap();
      await expect(page.locator('.sidebar [data-key^="p"]')).toHaveCount(2);
      await page.waitForTimeout(600);
      const box = (await row(3).boundingBox())!;
      await row(1).tap();
      await page.waitForTimeout(wait);
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] });
      await page.waitForTimeout(60);
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      // A busy machine is late to some: the rows had moved, and it is no test.
      if ((await page.evaluate(() => document.body.dataset.pressed)) !== String(ids[3])) continue;
      taken++;
      await expect(row(3), `down after ${wait} ms`).toHaveAttribute("aria-current", "true", { timeout: 2000 });
    }
    expect(taken).toBeGreaterThan(10);
  });
});
