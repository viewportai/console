import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectRelay } from "@viewportai/daemon/relay";
import { serve } from "@viewportai/daemon/server";
import { callTool, createTestRelay, createTestSupervisor, exit, fakeRunner } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { ClientTransport, clientNetwork, localSocket } from "../src/daemons/client-network.js";
import { DaemonRequestError, TransportError } from "../src/daemons/transport.js";
import { loadOrCreateIdentity, memoryVault } from "../src/store/identity.js";
import { until } from "../src/testing/index.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpd-cn-"));
  made.push(dir);
  return dir;
};

describe("clientNetwork over the real daemon", () => {
  it("pairs through a relay (no viewer token), survives a relay drop, and maps errors", async () => {
    const supervisor = createTestSupervisor({
      runners: [fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
    });
    const relay = await createTestRelay();
    const link = await connectRelay(supervisor, {
      url: relay.url,
      serve: { name: "relay-box", clock: supervisor.clock },
    });
    const app = await createConsole({
      home: false,
      identityVault: memoryVault(),
      env: {},
      webRoot: false,
      clock: supervisor.clock,
      random: () => 0,
    });
    try {
      const offer = await link.server.pair({ relayUrl: relay.url });
      const paired = await app.daemons.pair(offer.link);
      const id = paired.daemon.daemon_id;
      expect(paired.daemon.relay_url).toBe(relay.url);
      expect(await app.services.registry.relayToken(id)).toBeUndefined();
      expect(app.services.hub.state(id)).toMatchObject({ status: "online", path: "relay" });
      await expect(app.daemons.pair(offer.link, { replace: true })).rejects.toMatchObject({
        code: "console.pair_link_used",
      });
      const error = await app.services.hub
        .request(id, { type: "session.events", session_id: "ses_0000000000000000000000ZZZZ", after_seq: 0 })
        .catch((e) => e);
      expect(error).toMatchObject({
        code: "daemon.session_not_found",
        status: 404,
        details: { daemon: { code: "daemon.session_not_found" } },
      });
      relay.dropDaemon(id);
      // Whether the client sees the drop as a dead channel or not, Console gets back to a working channel.
      const ticking = setInterval(() => supervisor.clock.advance(1000), 5);
      try {
        await until(
          async () =>
            (await app.services.hub.request(id, { type: "ping" }).then(
              () => true,
              () => undefined,
            )) ?? undefined,
          8000,
        );
      } finally {
        clearInterval(ticking);
      }
    } finally {
      await app.close();
      await link.close();
      await relay.close();
      await supervisor.close();
    }
  });

  it("reports an unreachable direct target as unreachable, and a refused handshake as advisory", async () => {
    const identity = await loadOrCreateIdentity(memoryVault());
    const network = clientNetwork({
      store: { get: async () => undefined, set: async () => {}, list: async () => [], delete: async () => {} },
      directBudgetMs: 500,
    });
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "box" });
    const offer = await server.pair({ directUrl: server.directUrl! });
    await server.close();
    const { parsePairLink } = await import("../src/pairing/link.js");
    const link = parsePairLink(offer.link);
    await expect(network.pair(link, { identity, name: "Console", target: "direct" })).rejects.toBeInstanceOf(
      TransportError,
    );
    await expect(network.pair(link, { identity, name: "Console", target: "relay" })).rejects.toMatchObject({
      code: "console.daemon_offline",
    });
    const transport = network.connect(
      { daemonId: "vpd_aaaaaaaaaaaaaaaaaaaaaaaaaa", publicKeyB64: link.daemonPublicKeyB64 },
      identity,
    );
    await expect(transport.open()).rejects.toBeInstanceOf(Error);
    expect(transport.state.status).not.toBe("online");
    await expect(transport.request({ type: "ping" })).rejects.toMatchObject({ code: "console.daemon_offline" });
    await transport.close();
    await supervisor.close();
  });

  it("ClientTransport: aborts, closes, and daemon errors keep their code", async () => {
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "box" });
    const app = await createConsole({ home: false, identityVault: memoryVault(), env: {}, webRoot: false });
    try {
      const paired = await app.daemons.pair((await server.pair({ directUrl: server.directUrl! })).link);
      const transport =
        app.services.registry.get(paired.daemon.daemon_id) &&
        (await app.services.registry.target(paired.daemon.daemon_id));
      const t = app.services.hub.network.connect(transport!, app.identity);
      await t.open();
      await t.open();
      const controller = new AbortController();
      controller.abort(new Error("gone"));
      await expect(t.request({ type: "ping" }, { signal: controller.signal })).rejects.toThrow("gone");
      const live = new AbortController();
      expect((await t.request({ type: "ping" }, { signal: live.signal })).at).toBeDefined();
      const failed = await t.request({ type: "hello", protocols: ["nope"] }).catch((e) => e);
      expect(failed).toBeInstanceOf(DaemonRequestError);
      expect(failed.toJSON().code).toBe("daemon.invalid_request");
      const states: string[] = [];
      t.onState((s) => states.push(s.status));
      await server.close();
      await until(() => t.state.status === "offline" || undefined);
      expect(states).toContain("offline");
      await t.close();
      expect(ClientTransport.name).toBe("ClientTransport");
    } finally {
      await app.close();
      await supervisor.close();
    }
  });

  it("local socket: refused without a 0600 token, absent socket, or a wrong token", async () => {
    const home = scratch();
    const network = clientNetwork({
      store: { get: async () => undefined, set: async () => {}, list: async () => [], delete: async () => {} },
      daemonHome: home,
    });
    expect(await network.local?.()).toBeUndefined();
    fs.writeFileSync(path.join(home, "token"), "abc\n", { mode: 0o644 });
    fs.chmodSync(path.join(home, "token"), 0o644);
    expect(await network.local?.()).toBeUndefined();
    fs.chmodSync(path.join(home, "token"), 0o600);
    expect(await network.local?.()).toBeUndefined();
    const supervisor = createTestSupervisor({ runners: [] });
    const daemonHome = scratch();
    const server = await serve(supervisor, { home: daemonHome, direct: false, name: "local" });
    try {
      expect(await localSocket(path.join(daemonHome, "daemon.sock"), "wrong-token")).toBeUndefined();
      const token = fs.readFileSync(path.join(daemonHome, "token"), "utf8").trim();
      const local = (await localSocket(path.join(daemonHome, "daemon.sock"), token))!;
      expect((await local.hello()).role).toBe("owner");
      await expect(
        local.offer({ role: "controller", direct_url: "ws://127.0.0.1:1/v1/connect", ttl_ms: 30_000 }),
      ).rejects.toMatchObject({
        code: "daemon.pair_target_unreachable",
      });
      await local.close();
    } finally {
      await server.close();
      await supervisor.close();
    }
  });
});
