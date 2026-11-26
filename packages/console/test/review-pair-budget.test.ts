import net from "node:net";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { clientNetwork } from "../src/daemons/client-network.js";
import { parsePairLink } from "../src/pairing/link.js";
import { loadOrCreateIdentity, memoryVault } from "../src/store/identity.js";

const store = { get: async () => undefined, set: async () => {}, list: async () => [], delete: async () => {} };

/**
 * The direct budget (DESIGN 4.2) bounds reaching the target, not the operator: under `pair --confirm` the daemon
 * holds the first message until a person decides, which takes longer than any connect budget (e2e flake, lead).
 */
describe("pairing over Direct: the budget covers reaching the daemon, not the operator's confirmation", () => {
  it("pairs when the operator confirms after the direct budget has passed", async () => {
    const identity = await loadOrCreateIdentity(memoryVault());
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, {
      socket: false,
      direct: { host: "127.0.0.1", port: 0 },
      name: "slow-operator",
      confirmPair: () => new Promise((r) => setTimeout(() => r(true), 1500)),
    });
    try {
      const network = clientNetwork({ store, directBudgetMs: 500 });
      const offer = await server.pair({ directUrl: server.directUrl! });
      const channel = await network.pair(parsePairLink(offer.link), { identity, name: "Console", target: "direct" });
      expect(channel.path).toBe("direct");
      await channel.transport.close();
    } finally {
      await server.close();
      await supervisor.close();
    }
  });

  it("reports a target that accepts TCP but never answers as unreachable, within the budgets", async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as net.AddressInfo).port;
    try {
      const identity = await loadOrCreateIdentity(memoryVault());
      const supervisor = createTestSupervisor({ runners: [] });
      const server = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "x" });
      const offer = await server.pair({ directUrl: server.directUrl! });
      await server.close();
      await supervisor.close();
      // The daemon checks an offer's target when it makes it; point the parsed link at the silent server instead.
      const link = { ...parsePairLink(offer.link), directUrl: `ws://127.0.0.1:${port}/v1/connect` };
      const network = clientNetwork({ store, directBudgetMs: 300, handshakeBudgetMs: 300 });
      const started = Date.now();
      await expect(network.pair(link, { identity, name: "Console", target: "direct" })).rejects.toMatchObject({
        code: "console.daemon_offline",
        details: { reason: "unreachable" },
      });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => silent.close(r));
    }
  });
});
