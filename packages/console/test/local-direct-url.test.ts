import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { memoryVault } from "../src/store/identity.js";

/** DESIGN 4.5: local pairing redeems over the daemon's real Direct address, read from its daemon.json. */
describe("pairing the daemon on this machine", () => {
  it("uses the Direct URL the daemon recorded, on a non-default port, and explains Direct off", async () => {
    const daemonHome = fs.mkdtempSync(path.join(os.homedir(), ".vpd-local-"));
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, { home: daemonHome, direct: { host: "127.0.0.1", port: 0 }, name: "local" });
    const app = await createConsole({
      home: false,
      env: {},
      identityVault: memoryVault(),
      webRoot: false,
      config: { daemon: { home: daemonHome } },
    });
    try {
      expect(server.directUrl).not.toContain(":7070/");
      const state = path.join(daemonHome, "daemon.json");
      fs.writeFileSync(state, JSON.stringify({ direct_url: server.directUrl }), { mode: 0o600 });
      const paired = await app.daemons.pairLocal();
      expect(paired.daemon.direct_url).toBe(server.directUrl);
      expect(paired.warnings.join(" ")).not.toMatch(/assumed/);

      fs.writeFileSync(state, JSON.stringify({ direct_url: null }), { mode: 0o600 });
      await expect(app.daemons.pairLocal()).rejects.toMatchObject({
        code: "console.pair_unreachable",
        details: { reason: "direct_off" },
      });
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
      fs.rmSync(daemonHome, { recursive: true, force: true });
    }
  });
});
