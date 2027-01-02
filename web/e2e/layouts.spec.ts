// Sessions with splits and tabs, made by another client.
import type { Page } from "@playwright/test";
import { expect, logIn, shell, test } from "./fixture.ts";

const shown = (page: Page) => page.locator(".slot:not([hidden]) .pane");
const rows = (page: Page, pane: number) => page.locator(`.pane[data-pane="${pane}"] .xterm-rows`);
/** The columns each pane on screen has, as the server told its terminal. */
const size = async (page: Page, pane: number) => (await rows(page, pane).locator(":scope > div").count());

test("a split and a tab by another client", async ({ host, page, faults }) => {
  const term = await shell(host, page, faults);
  const first = Number(await shown(page).getAttribute("data-pane"));
  await term.enter("echo FIRST-$((1+1))");
  await term.shows("FIRST-2");
  const tall = await size(page, first);

  const below = await host.place({ to: { case: "beside", value: { pane: first, down: true } } });
  await expect(shown(page)).toHaveCount(2);
  await expect(rows(page, below)).toContainText("$");
  // The same terminal, with its screen and the keyboard, and half the height.
  await expect(page.locator(`.pane[data-pane="${first}"] textarea`)).toBeFocused();
  await expect(rows(page, first)).toContainText("FIRST-2");
  await expect.poll(() => size(page, first)).toBeLessThan(tall / 2 + 1);

  await page.locator(`.pane[data-pane="${below}"] .xterm-screen`).click();
  await expect(page.locator(`.pane[data-pane="${below}"]`)).toHaveClass("pane focused");
  await page.keyboard.type("echo BELOW-$((2+2))\n");
  await expect(rows(page, below)).toContainText("BELOW-4");
  await expect(rows(page, first)).not.toContainText("BELOW");

  const other = await host.place({ to: { case: "session", value: first } });
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("button").nth(1).click();
  await expect(shown(page)).toHaveCount(1);
  await expect(page.locator(`.pane[data-pane="${other}"] textarea`)).toBeFocused();
  // Off screen, its output is not streamed; back, it catches up.
  await expect(page.locator(`.pane[data-pane="${first}"]`)).toBeHidden();
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("button").first().click();
  await expect(shown(page)).toHaveCount(2);
  await expect(rows(page, below)).toContainText("BELOW-4");

  await page.reload();
  await expect(shown(page)).toHaveCount(2);
  await expect(page.locator(`.pane[data-pane="${below}"]`)).toHaveClass("pane focused");
});

test("a pane whose WebGL context is lost still shows its text", async ({ host, page, faults, browserName }) => {
  test.skip(browserName !== "chromium", "the other headless browsers have no WebGL");
  await page.addInitScript(() => sessionStorage.setItem("test.webgl", "1"));
  await host.session();
  await logIn(page, faults, await host.web());
  const canvas = page.locator(".slot:not([hidden]) .xterm-screen canvas");
  await expect(canvas.first()).toBeAttached();
  await canvas.evaluateAll((all: HTMLCanvasElement[]) => {
    for (const one of all) one.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  });
  await page.locator(".slot:not([hidden]) .xterm-screen").click();
  await page.keyboard.type("echo STILL-$((3+3))\n");
  await expect(page.locator(".slot:not([hidden]) .xterm-rows")).toContainText("STILL-6");
});
