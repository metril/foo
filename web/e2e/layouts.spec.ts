// Sessions with splits and tabs, made by another client.
import { fromBinary } from "@bufbuild/protobuf";
import type { Page } from "@playwright/test";
import { ClientMessageSchema } from "../src/gen/foo_pb.ts";
import { CONTROL, FrameReader } from "../src/wire/frames.ts";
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

/** As if the page's window had the focus, or not: headless ones all think they have. */
const setFocus = (page: Page, has: boolean) =>
  page.evaluate((has) => {
    document.hasFocus = () => has;
    dispatchEvent(new Event(has ? "focus" : "blur"));
  }, has);

/** What the page asks of sizes, from now on: every Resize, and every attachment that takes one. */
function sizings(page: Page): string[] {
  const asked: string[] = [];
  const reader = new FrameReader((type, _, payload) => {
    if (type !== CONTROL) return;
    const { body } = fromBinary(ClientMessageSchema, payload);
    if (body.case === "resize" || (body.case === "attach" && !body.value.readOnly)) asked.push(`${body.case} ${body.value.pane}`);
  });
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => typeof payload !== "string" && reader.push(new Uint8Array(payload))),
  );
  return asked;
}

test("only the page in use sizes the panes", async ({ page, context, host, faults }) => {
  await shell(host, page, faults);
  const first = Number(await shown(page).getAttribute("data-pane"));
  const sizes = async () => (await host.json<{ panes: { pane: number; cols: number; rows: number }[] }>("ls")).panes;
  await expect.poll(async () => (await sizes())[0]!.cols).toBeGreaterThan(80);
  const [large] = await sizes();

  const second = await context.newPage();
  await second.addInitScript(() => (document.hasFocus = () => false));
  await second.setViewportSize({ width: 800, height: 420 });
  const asked = sizings(second);
  await second.goto(new URL(page.url()).origin);
  await expect(second.locator(".term.live")).toBeVisible();
  await expect(second.locator(".xterm-rows > div")).toHaveCount(large!.rows);

  const below = await host.place({ to: { case: "beside", value: { pane: first, down: true } } });
  for (const one of [page, second]) await expect(shown(one)).toHaveCount(2);
  // The page in use fits both.
  await expect.poll(async () => (await sizes()).map((p) => p.rows < large!.rows && p.cols === large!.cols)).toEqual([true, true]);
  await expect(rows(second, below)).toContainText("$");
  const fitted = await sizes();
  for (const pane of [first, below]) {
    await expect.poll(() => size(second, pane)).toBe(fitted.find((p) => p.pane === pane)!.rows);
  }
  await second.setViewportSize({ width: 760, height: 400 });
  await second.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  expect(asked).toEqual([]);
  expect(await sizes()).toEqual(fitted);

  // Used, the second sizes every pane it shows, and the first leaves them so.
  await setFocus(page, false);
  await setFocus(second, true);
  await second.locator(`.pane[data-pane="${first}"] .xterm-screen`).click();
  await expect.poll(async () => (await sizes()).every((p) => p.cols < large!.cols)).toBe(true);
  const small = await sizes();
  for (const pane of [first, below]) {
    await expect.poll(() => size(page, pane)).toBe(small.find((p) => p.pane === pane)!.rows);
  }
  await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  expect(await sizes()).toEqual(small);
});
