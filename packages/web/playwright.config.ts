import { defineConfig } from "@playwright/test";
// @ts-expect-error: a plain ESM helper shared with the fixture scripts
import { chromiumPath } from "./e2e/browser.mjs";

const PORT = Number(process.env.E2E_PORT ?? 7391);

/**
 * End to end against the real built Console (packages/console/dist with dist/web) driven by keyless in-process
 * daemons (e2e/fixture-server.mjs). Uses a Chromium already in the shared Playwright cache; never downloads one.
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: { executablePath: chromiumPath() as string | undefined },
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: "node e2e/fixture-server.mjs",
    env: { CONSOLE_PORT: String(PORT), CONTROL_PORT: String(PORT + 1), GATE_PORT: String(PORT + 2) },
    url: `http://127.0.0.1:${PORT}/health`,
    reuseExistingServer: !process.env.CI,
    stdout: "ignore",
    stderr: "pipe",
    timeout: 30_000,
  },
});
