// What the fixture makes of a navigation that WebKit drops, shown with the
// recorder doing to `GET /` what was seen.
import { Recorder } from "./record.ts";
import { DROPPED, expect, type Faults, type Host, popup, test, visit } from "./fixture.ts";

/** Of a load that a test leaves hanging, WebKit says so as the test ends it. */
async function leave(page: import("@playwright/test").Page, faults: Faults): Promise<void> {
  await page.goto("about:blank");
  faults.errors = faults.errors.filter((error) => error !== DROPPED);
}

test.skip(({ browserName }) => browserName !== "webkit", "only WebKit's tests are recorded");

/** A logged-in link, and the recorder in front of it, made quick to judge. */
async function recorded(host: Host): Promise<{ url: string; record: Recorder; asked(): number }> {
  await host.session();
  const url = await host.web();
  const record = host.record!;
  record.patience = 3_000;
  return { url, record, asked: () => record.report().split("GET / (").length - 1 };
}

test("asks once more for a page that was answered and dropped", async ({ page, host, faults }) => {
  const { url, record, asked } = await recorded(host);
  faults.hosts.add(new URL(url).host);
  record.faults.push("dropped");
  expect(await visit(page, url)).toBe(true);
  await expect(page.locator(".sidebar")).toBeVisible();
  expect(asked()).toBe(2);
  // A real one tells its length, without which no drop of it would be known.
  expect(await page.evaluate(async () => (await fetch("/", { cache: "no-store" })).headers.get("content-length"))).toMatch(/^\d+$/);

  // The same for a window of its own.
  record.faults.push("dropped");
  const own = await popup(page, () => page.getByRole("button", { name: "Open in its own window" }).click());
  await expect(own.locator(".term.live")).toBeVisible();
});

test("fails when the second asking is dropped too", async ({ page, host, faults }) => {
  const { url, record, asked } = await recorded(host);
  faults.hosts.add(new URL(url).host);
  record.faults.push("dropped", "dropped");
  await expect(visit(page, url, { timeout: 8_000 })).rejects.toThrow("Timeout");
  expect(asked()).toBe(2);
  await leave(page, faults);
});

test("fails, asking once, for a page whose body stops short", async ({ page, host, faults }) => {
  const { url, record, asked } = await recorded(host);
  faults.hosts.add(new URL(url).host);
  record.faults.push("short");
  await expect(visit(page, url, { timeout: 8_000 })).rejects.toThrow("Timeout");
  expect(asked()).toBe(1);
  await leave(page, faults);
});

test("fails, asking once, for a page that is never answered", async ({ page, host, faults }) => {
  const { url, record, asked } = await recorded(host);
  faults.hosts.add(new URL(url).host);
  record.faults.push("unanswered");
  await expect(visit(page, url, { timeout: 8_000 })).rejects.toThrow("Timeout");
  expect(asked()).toBe(1);
  await leave(page, faults);
});
