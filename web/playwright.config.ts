// Run by scripts/web.sh e2e, in Playwright's image, against build/dist/foo.
import { defineConfig, devices } from "@playwright/test";

const BUDGETS = /budgets\.spec\.ts/;
// The other headless browsers have no WebGL.
const WEBGL = /webgl\.spec\.ts/;

export default defineConfig({
  testDir: "e2e",
  outputDir: "../build/web/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  workers: "100%",
  reporter: "list",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: { viewport: { width: 1280, height: 720 }, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", testIgnore: BUDGETS, use: devices["Desktop Chrome"] },
    { name: "firefox", testIgnore: [BUDGETS, WEBGL], use: devices["Desktop Firefox"] },
    { name: "webkit", testIgnore: [BUDGETS, WEBGL], use: devices["Desktop Safari"] },
    // Timed, so one at a time, and run by itself.
    { name: "budgets", testMatch: BUDGETS, workers: 1, use: devices["Desktop Chrome"] },
  ],
});
