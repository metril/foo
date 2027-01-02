// WebGL contexts, of which a browser gives a page only so many. Chromium alone
// runs these: the other headless browsers have no WebGL.
import type { Page } from "@playwright/test";
import { expect, logIn, test } from "./fixture.ts";

/** How the visible pane draws: with a live context of WebGL, or not. */
const draws = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLCanvasElement>(".slot:not([hidden]) .xterm-screen canvas")].some(
      (canvas) => canvas.getContext("webgl2")?.isContextLost() === false,
    ),
  );

test("the visible pane draws with WebGL, however many came before", async ({ host, page, faults }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => sessionStorage.setItem("test.webgl", "1"));
  const crowded: string[] = [];
  page.on("console", (message) => /WebGL context/i.test(message.text()) && crowded.push(message.text()));
  for (let i = 0; i < 20; i++) await host.session();
  await logIn(page, faults, await host.web());
  const rows = page.locator(".row");
  await expect(rows).toHaveCount(20);
  const visit = async (i: number) => {
    await rows.nth(i).click();
    await expect(rows.nth(i)).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".slot:not([hidden]) .term.live")).toBeVisible();
    await expect.poll(() => draws(page)).toBe(true);
  };
  for (let i = 0; i < 20; i++) await visit(i);
  // The recent ones, which kept their terminals.
  for (let i = 18; i >= 11; i--) await visit(i);
  expect(crowded).toEqual([]);

  // One that lost its context has one again when it is next shown.
  await page.evaluate(() => {
    for (const canvas of document.querySelectorAll<HTMLCanvasElement>(".slot:not([hidden]) .xterm-screen canvas")) {
      canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    }
  });
  // xterm.js waits this long for the context to come back before it gives up.
  await expect.poll(() => draws(page), { timeout: 10_000 }).toBe(false);
  await page.waitForTimeout(3_500);
  await visit(12);
  await visit(11);

  // What coming back to a recent pane costs, until it is drawn with its text.
  const cost = await page.evaluate(async () => {
    const rows = [...document.querySelectorAll<HTMLButtonElement>(".row")];
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const from = performance.now();
      rows[i % 2 ? 11 : 12]!.click();
      await frame();
      await frame();
      times.push(performance.now() - from);
    }
    return times.sort((a, b) => a - b);
  });
  console.log(`back to a recent pane, two frames: median ${cost[10]!.toFixed(1)} ms, worst ${cost[19]!.toFixed(1)} ms`);
});

test("a pane whose WebGL context is lost still shows its text", async ({ host, page, faults }) => {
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
