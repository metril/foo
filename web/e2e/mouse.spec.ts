// Finding by the mouse: each control of the list, the hidden list, the filter,
// Activity and the picker, and after each what is shown, where the keyboard is,
// and that no program was sent a byte.
import type { Locator, Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, test, reload } from "./fixture.ts";

const FOO = new URL("../../build/dist/foo", import.meta.url).pathname;
const NAMES = ["api", "Add currency field", "Nightly build"];

const sidebar = (page: Page) => page.locator(".sidebar");
const row = (page: Page, name: string) => page.locator(".sidebar .row[data-session]", { hasText: name });
const act = (page: Page, name: string) => page.locator(".act", { hasText: name });
const terminal = (page: Page) => page.locator(".pane.focused textarea");
const picker = (page: Page) => page.locator("dialog.picker");
const words = (page: Page) => picker(page).locator("input");
const button = (scope: Locator | Page, name: string | RegExp) => scope.getByRole("button", { name });
const eye = (page: Page) => page.locator("[data-eye]");

/** The keyboard is in the shown session's terminal, which is `name`'s. */
async function at(page: Page, name: string): Promise<void> {
  await expect(page).toHaveTitle(new RegExp(name));
  await expect(page.locator(".slot:not([hidden]) .term.live")).toBeVisible();
  await expect(terminal(page)).toBeFocused();
}

/**
 * Sessions whose programs write down every byte they are sent, and ask for the
 * mouse, so that a press that reached one would be written too.
 */
async function fill(host: Host, page: Page, faults: Faults, side: string, hidden = false): Promise<void> {
  const reports = ["", "waiting \"Add the index now?\"", "done"];
  const ids: number[] = [];
  for (const [i, report] of reports.entries()) {
    const said = report && `{ sleep 1; ${FOO} agent ${report}; } & `;
    const program = `${said}stty raw -echo; printf '\\033[?1000h\\033[?1006hready'; exec cat > "$HOME/typed${i}"`;
    ids.push((JSON.parse(await host.run(["new", "--json", "--", "sh", "-c", program])) as { pane: number }).pane);
  }
  await Promise.all(NAMES.map((name, i) => host.rename(ids[i]!, name)));
  const url = await host.web();
  await logIn(page, faults, url);
  await page.evaluate((prefs) => localStorage.setItem("foo.list", JSON.stringify(prefs)), { side });
  await reload(page);
  await expect(page.locator(".sidebar .row.needs[data-session]")).toHaveCount(1);
  await expect(page.locator(".sidebar .row.done[data-session]")).toHaveCount(1);
  await row(page, NAMES[0]!).click();
  await at(page, NAMES[0]!);
  if (!hidden) return;
  await page.keyboard.press("Control+Shift+Slash");
  await expect(sidebar(page)).toHaveCount(0);
}

/** No program was sent anything. */
function silent(host: Host): void {
  expect(NAMES.map((_, i) => host.read(`typed${i}`))).toEqual(["", "", ""]);
}

async function bringUp(page: Page): Promise<void> {
  await page.keyboard.press("Shift+Alt+S");
  await expect(page.locator(".sidebar.over")).toBeVisible();
}

for (const side of ["left", "top"]) {
  test(`picker on the ${side}: a row, the field's parts, the close button and outside`, async ({ page, host, faults }) => {
    await fill(host, page, faults, side);
    await button(sidebar(page), "Go to a session or pane").click();
    await expect(words(page)).toBeFocused();
    await picker(page).locator(".hint").click();
    await picker(page).locator(".find > svg").click();
    await expect(words(page)).toBeFocused();
    await page.locator(".hit", { hasText: NAMES[2]! }).click();
    await at(page, NAMES[2]!);

    await button(sidebar(page), "Go to a session or pane").click();
    await button(picker(page), "Close").click();
    await expect(picker(page)).toHaveCount(0);
    await at(page, NAMES[2]!);

    await button(sidebar(page), "Go to a session or pane").click();
    await expect(words(page)).toBeFocused();
    // Over the terminal, which asked for the mouse.
    await page.mouse.click(1200, 680);
    await expect(picker(page)).toHaveCount(0);
    await at(page, NAMES[2]!);
    silent(host);
  });
}

test("the list and its filter on a side", async ({ page, host, faults }) => {
  await fill(host, page, faults, "left");
  await row(page, NAMES[1]!).click();
  await at(page, NAMES[1]!);
  const field = page.locator(".filter input");
  await button(sidebar(page), "Filter the list").click();
  await expect(field).toBeFocused();
  await page.keyboard.type("night");
  await row(page, NAMES[2]!).click();
  await at(page, NAMES[2]!);
  await button(sidebar(page), "Clear the filter").click();
  await expect(field).toHaveCount(0);
  await at(page, NAMES[2]!);
  await button(sidebar(page), "Filter the list").click();
  await page.keyboard.type("api");
  await button(sidebar(page), "Close the filter").click();
  await expect(field).toHaveCount(0);
  await at(page, NAMES[2]!);
  silent(host);
});

test("Activity on a side", async ({ page, host, faults }) => {
  await fill(host, page, faults, "left");
  await eye(page).click();
  await act(page, NAMES[1]!).click();
  await at(page, NAMES[1]!);
  await expect(page.locator(".activity")).toBeVisible();
  await eye(page).click();
  await expect(page.locator(".activity")).toHaveCount(0);
  await at(page, NAMES[1]!);
  silent(host);
});

for (const side of ["top", "bottom"]) {
  test(`Activity on a bar at the ${side}`, async ({ page, host, faults }) => {
    await fill(host, page, faults, side);
    const panel = page.locator(".activity");
    const field = panel.locator("input");
    await eye(page).click();
    await field.click();
    await expect(field).toBeFocused();
    await page.keyboard.type("night");
    await button(panel, "Clear the filter").click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("");
    await panel.locator(".filter > svg").click();
    await expect(panel).toBeVisible();
    await act(page, NAMES[2]!).click();
    await expect(panel).toHaveCount(0);
    await at(page, NAMES[2]!);
    // The bar's own list.
    await row(page, NAMES[1]!).click();
    await at(page, NAMES[1]!);
    await row(page, NAMES[2]!).click();
    await at(page, NAMES[2]!);
    await eye(page).click();
    await expect(panel).toBeVisible();
    await eye(page).click();
    await expect(panel).toHaveCount(0);
    await at(page, NAMES[2]!);
    silent(host);
  });
}

test("the hidden list, brought up: its rows, Activity and the filter", async ({ page, host, faults }) => {
  await fill(host, page, faults, "left", true);
  await bringUp(page);
  await row(page, NAMES[1]!).click();
  await at(page, NAMES[1]!);
  await expect(sidebar(page)).toHaveCount(0);

  await bringUp(page);
  await eye(page).click();
  await act(page, NAMES[2]!).click();
  await at(page, NAMES[2]!);
  await expect(sidebar(page)).toHaveCount(0);

  const field = page.locator(".filter input");
  await bringUp(page);
  await button(sidebar(page), "Filter the list").click();
  await expect(field).toBeFocused();
  await page.keyboard.type("api");
  await button(sidebar(page), "Clear the filter").click();
  await expect(field).toHaveCount(0);
  await expect(sidebar(page).locator(":focus")).toHaveCount(1);
  await button(sidebar(page), "Filter the list").click();
  await button(sidebar(page), "Close the filter").click();
  await expect(sidebar(page).locator(":focus")).toHaveCount(1);
  await button(sidebar(page), "Filter the list").click();
  await page.keyboard.type("api");
  await row(page, NAMES[0]!).click();
  await at(page, NAMES[0]!);
  await expect(sidebar(page)).toHaveCount(0);
  silent(host);
});

// Firefox and WebKit send no focusout for what is removed with the keyboard.
test("the hidden list leaves the terminal as Esc, the key or the eye closes what is in it", async ({ page, host, faults }) => {
  await fill(host, page, faults, "left", true);
  await bringUp(page);
  await page.keyboard.press("/");
  await expect(page.locator(".filter input")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(sidebar(page)).toHaveCount(0);
  await at(page, NAMES[0]!);

  await page.keyboard.press("Shift+Alt+F");
  await expect(page.locator(".filter input")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sidebar(page)).toHaveCount(0);
  await at(page, NAMES[0]!);

  for (const close of [() => page.keyboard.press("Escape"), () => page.keyboard.press("Shift+Alt+A"), () => eye(page).click()]) {
    await page.keyboard.press("Shift+Alt+A");
    await expect(page.locator(".act").first()).toBeFocused();
    await close();
    await expect(sidebar(page)).toHaveCount(0);
    await at(page, NAMES[0]!);
  }
  silent(host);
});

for (const filtered of [false, true]) {
  test(`a row that ends with the keyboard hands it on${filtered ? ", under a filter" : ""}`, async ({ page, host, faults }) => {
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(await host.session());
    await logIn(page, faults, await host.web());
    const rows = page.locator(".sidebar .row[data-session]");
    await expect(rows).toHaveCount(6);
    if (filtered) {
      await page.keyboard.press("Shift+Alt+F");
      await page.keyboard.type("sh");
    }
    await rows.first().focus();
    for (const [i, id] of ids.slice(0, 5).entries()) {
      await expect(rows.first()).toBeFocused();
      await host.run(["kill", String(id)]);
      await expect(rows).toHaveCount(5 - i);
      await expect(sidebar(page).locator(".row[data-session]:focus")).toHaveCount(1);
    }
  });
}
