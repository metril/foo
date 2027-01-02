// What a failed WebKit test says of `foo web`.
import { expect, logIn, test } from "./fixture.ts";

test("records each connection's request and answer, and no code", async ({ page, host, faults, browserName }) => {
  test.skip(browserName !== "webkit", "only WebKit's tests are recorded");
  await host.session();
  const url = await host.web();
  await logIn(page, faults, url);
  const report = host.record!.report();
  expect(report).toMatch(/GET \/ \(\+\d+ ms\) -> HTTP\/1\.1 200 OK/);
  expect(report).toMatch(/GET \/ws \(\+\d+ ms\) -> HTTP\/1\.1 101/);
  expect(report).not.toContain(new URL(url).hash.slice("#code=".length));
  expect(report).not.toContain("#");
});
