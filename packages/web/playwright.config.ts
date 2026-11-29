import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { isolateDaemonHomes } from "../../scripts/daemon-homes.mjs";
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
// The fixture's daemons register their homes in a temp registry, never the owner's ~/.viewport/daemon-homes. Made
// once in the runner (workers inherit it); e2e/global-teardown.ts removes it and fails on a leak.
const DAEMON_HOMES = isolateDaemonHomes();
const PORT = Number(process.env.E2E_PORT);
// The fixture logs its errors here; tests read its tail when the server is gone, and CI uploads e2e-logs/.
process.env.E2E_FIXTURE_LOG ??= path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "e2e-logs",
  `fixture-${PORT}.log`,
);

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
  // Fails the whole run with the fixture's last error when the server dies at start.
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: { executablePath: chromiumPath() as string | undefined },
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: "node e2e/fixture-server.mjs",
    env: {
      CONSOLE_PORT: String(PORT),
      CONTROL_PORT: String(PORT + 1),
      GATE_PORT: String(PORT + 2),
      E2E_WEB_ROOT: process.env.E2E_WEB_ROOT ?? "",
      E2E_FIXTURE_LOG: process.env.E2E_FIXTURE_LOG,
      VIEWPORT_DAEMON_HOMES_DIR: DAEMON_HOMES,
    },
    // Ready when the control server answers: it starts last, after every seed.
    url: `http://127.0.0.1:${PORT + 1}/health`,
    // Every run starts and stops its own fixture server: two runs at once never share (or kill) one.
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "pipe",
    timeout: 30_000,
  },
});
