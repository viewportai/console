import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { loopbackFor } from "../src/daemons/pairing.js";
import { memoryVault } from "../src/store/identity.js";
import { until } from "../src/testing/index.js";

/** DESIGN 4.5: local pairing redeems over the daemon's real Direct address, read from its daemon.json. */
describe("loopbackFor", () => {
  it("turns an every-interface listen address into the loopback one", () => {
    expect(loopbackFor("ws://0.0.0.0:7070/v1/connect")).toBe("ws://127.0.0.1:7070/v1/connect");
    expect(loopbackFor("ws://[::]:7071/v1/connect")).toBe("ws://[::1]:7071/v1/connect");
    expect(loopbackFor("ws://10.0.0.5:7070/v1/connect")).toBe("ws://10.0.0.5:7070/v1/connect");
  });
});

describe("a daemon.json that belongs to another daemon", () => {
  it("is ignored: its Direct-off claim does not block pairing the daemon that answers", async () => {
    const { createTestConsole } = await import("../src/testing/index.js");
    const { inProcessDaemon } = await import("../src/daemons/in-process.js");
    await using tc = await createTestConsole();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { name: "here" });
    const network = tc.app.services.hub.network as unknown as {
      add(d: unknown): Promise<void>;
      setLocal(d: unknown): void;
      local?: () => Promise<unknown>;
    };
    await network.add(daemon);
    network.setLocal(daemon);
    const original = network.local!.bind(network);
    network.local = async () => ({ ...((await original()) as object), directUrl: null, daemonId: "vpd_someoneelse" });
    const paired = await tc.app.daemons.pairLocal();
    expect(paired.daemon.daemon_id).toBe(await daemon.daemonId());
    expect(paired.warnings.join(" ")).toMatch(/assumed ws:\/\/127\.0\.0\.1:7070/);
    await daemon.close();
  });
});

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

      // On the next start the working pairing is kept, paired_at and all; it is not paired again.
      const kept = await app.daemons.pairLocal({ keep: true });
      expect(kept.kept).toBe(true);
      expect(kept.daemon.paired_at).toBe(paired.daemon.paired_at);

      // A daemon listening on every interface records ws://0.0.0.0:<port>; Console dials it over loopback.
      const port = new URL(server.directUrl!).port;
      fs.writeFileSync(state, JSON.stringify({ direct_url: `ws://0.0.0.0:${port}/v1/connect` }), { mode: 0o600 });
      const anyInterface = await app.daemons.pairLocal();
      expect(anyInterface.daemon.direct_url).toBe(`ws://127.0.0.1:${port}/v1/connect`);

      // A symlinked daemon.json is refused, not followed.
      fs.rmSync(state);
      const elsewhere = path.join(daemonHome, "elsewhere.json");
      fs.writeFileSync(elsewhere, JSON.stringify({ direct_url: null }), { mode: 0o600 });
      fs.symlinkSync(elsewhere, state);
      const viaLink = await app.daemons.pairLocal().catch((e: unknown) => e);
      expect(viaLink).not.toMatchObject({ details: { reason: "direct_off" } });
      fs.rmSync(state);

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

describe("a local daemon restarted on another Direct port", () => {
  it("is found again from its daemon.json without restarting Console", async () => {
    const daemonHome = fs.mkdtempSync(path.join(os.homedir(), ".vpd-move-"));
    const supervisor = createTestSupervisor({ runners: [] });
    let server = await serve(supervisor, { home: daemonHome, direct: { host: "127.0.0.1", port: 0 }, name: "mover" });
    const app = await createConsole({
      home: false,
      env: {},
      identityVault: memoryVault(),
      webRoot: false,
      config: { daemon: { home: daemonHome } },
    });
    try {
      const state = path.join(daemonHome, "daemon.json");
      const write = (url: string, id?: string) =>
        fs.writeFileSync(state, JSON.stringify({ direct_url: url, ...(id ? { daemon_id: id } : {}) }), { mode: 0o600 });
      write(server.directUrl!);
      const { daemon } = await app.daemons.pairLocal();
      write(server.directUrl!, daemon.daemon_id);
      const hub = app.services.hub;
      await until(() => hub.isOnline(daemon.daemon_id) || undefined);
      const oldUrl = server.directUrl!;

      await server.close();
      await until(() => !hub.isOnline(daemon.daemon_id) || undefined);
      server = await serve(supervisor, { home: daemonHome, direct: { host: "127.0.0.1", port: 0 }, name: "mover" });
      expect(server.directUrl).not.toBe(oldUrl);
      write(server.directUrl!, daemon.daemon_id);

      await until(() => hub.isOnline(daemon.daemon_id) || undefined, 15_000);
      expect(app.services.registry.get(daemon.daemon_id)?.direct_url).toBe(server.directUrl);
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
      fs.rmSync(daemonHome, { recursive: true, force: true });
    }
  }, 30_000);
});
