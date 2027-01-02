// The list on every side: how it is laid out, and what the keyboard and the
// pointer do in it, as a second page sees it.
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, type Host, logIn, test, Wire } from "./fixture.ts";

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
  await page.reload();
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

  // Double-click renames too.
  await rows(page).nth(1).dblclick();
  await expect(field).toBeFocused();
  await page.keyboard.type("docs");
  await page.keyboard.press("Enter");
  await expect.poll(() => names(second)).toContain("docs");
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
  await page.reload();
  await ready(page);
  await expect(page.locator(".sidebar.bar.bottom")).toBeVisible();

  // The width, by keyboard, and kept.
  await choose(page, { side: "left" });
  await page.locator(".sizer").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.reload();
  await ready(page);
  expect((await page.locator(".sidebar").boundingBox())!.width).toBe(316);

  await page.keyboard.press("Control+Shift+Slash");
  await expect(page.locator(".sidebar")).toHaveCount(0);
  await page.reload();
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
