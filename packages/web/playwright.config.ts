import net from "node:net";
import { defineConfig } from "@playwright/test";
// @ts-expect-error: a plain ESM helper shared with the fixture scripts
import { chromiumPath } from "./e2e/browser.mjs";

/** Three consecutive free loopback ports (Console, control, gate), so concurrent runs never share a server. */
async function freePorts(): Promise<number> {
  const free = (port: number) =>
    new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    if ((await free(base)) && (await free(base + 1)) && (await free(base + 2))) return base;
  }
  throw new Error("No three consecutive free ports for the e2e fixture");
}

// Chosen once in the runner process; workers inherit E2E_PORT, so the config they load agrees.
process.env.E2E_PORT ??= String(await freePorts());
const PORT = Number(process.env.E2E_PORT);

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
    // Every run starts and stops its own fixture server: two runs at once never share (or kill) one.
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "pipe",
    timeout: 30_000,
  },
});
