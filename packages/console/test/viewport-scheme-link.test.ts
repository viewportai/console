import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/main.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole } from "../src/testing/index.js";

/**
 * The daemon prints `viewport://pair#...` links by default (no local http URL a sandboxed agent could listen on to
 * capture the link's secret). A pasted one pairs exactly like an http one: over the API and with the CLI.
 */
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const asViewportScheme = (link: string) => {
  const hash = link.indexOf("#");
  expect(hash).toBeGreaterThan(0);
  return `viewport://pair${link.slice(hash)}`;
};

describe("a viewport://pair link", () => {
  it("pairs through POST /api/v1/daemons {link}", async () => {
    await using tc = await createTestConsole();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { name: "scheme" });
    await (tc.app.services.hub.network as unknown as { add(d: unknown): Promise<void> }).add(daemon);
    const link = asViewportScheme((await daemon.offer()).link);
    const admin = await tc.as("ada", "admin");
    const preview = await admin.daemons.preview(link);
    expect(preview.daemon_id).toBe(await daemon.daemonId());
    const paired = await admin.daemons.pair(link);
    expect(paired.daemon).toMatchObject({ daemon_id: await daemon.daemonId(), role: "controller" });
    await daemon.close();
  });

  it("pairs with viewport-console pair <link>", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-scheme-"));
    made.push(home);
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { name: "scheme-cli" });
    await network.add(daemon);
    const lines: string[] = [];
    const io: CliIO = {
      out: (l) => lines.push(l),
      err: () => {},
      env: {},
      cwd: os.homedir(),
      consoleOptions: { network, identityVault: memoryVault() },
    };
    const link = asViewportScheme((await daemon.offer()).link);
    expect(await runCli(["--home", home, "pair", link], io)).toBe(0);
    expect(lines[0]).toMatch(/^Paired scheme-cli\s+vpd_/);
    await daemon.close();
  });
});
