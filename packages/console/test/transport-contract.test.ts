import {
  createIdentity,
  directTransport,
  memoryPairedDaemonStore,
  pair,
  relayTransport,
} from "@viewportai/daemon/client";
import { connectRelay } from "@viewportai/daemon/relay";
import { serve } from "@viewportai/daemon/server";
import { createTestRelay, createTestSupervisor } from "@viewportai/daemon/testing";
import { expect } from "vitest";
import WebSocket from "ws";
import { ClientTransport } from "../src/daemons/client-network.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { parsePairLink } from "../src/pairing/link.js";
import { loadOrCreateIdentity, memoryVault } from "../src/store/identity.js";
import { contractRunners, describeDaemonTransport } from "../src/testing/transport-contract.js";

const supervisor = () => createTestSupervisor({ runners: contractRunners() });
// The daemon dist Console builds against still allows a small action without action_digest; the round-2 daemon
// refuses it. Drop this when the daemon pin moves to that sha (the in-process daemon already enforces it).
const PRE_ROUND_2_DAEMON = { allowNeedsDigest: false };

describeDaemonTransport(
  "inProcessDaemon",
  async ({ supervisor, role }) => {
    const daemon = inProcessDaemon(supervisor);
    const network = inProcessNetwork();
    await network.add(daemon);
    const identity = await loadOrCreateIdentity(memoryVault());
    const { link } = await daemon.offer({ role });
    const channel = await network.pair(parsePairLink(link), { identity, name: "Console", target: "direct" });
    await channel.transport.request({ type: "hello", protocols: ["viewport.daemon/v1"] });
    return { transport: channel.transport, close: () => daemon.close() };
  },
  supervisor,
);

describeDaemonTransport(
  "daemon client over Direct (serve)",
  async ({ supervisor, role }) => {
    const server = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "contract" });
    const offer = await server.pair({ role });
    const client = await pair(offer.link, {
      identity: await createIdentity(),
      store: memoryPairedDaemonStore(),
      name: "Console",
      transports: () => [directTransport(server.directUrl!, { WebSocket: WebSocket as never })],
    });
    return { transport: ClientTransport.of(client), close: () => server.close() };
  },
  supervisor,
  PRE_ROUND_2_DAEMON,
);

describeDaemonTransport(
  "daemon client over the relay (createTestRelay)",
  async ({ supervisor, role }) => {
    // No viewer token: the relay admits viewers openly, the link carries no `t`, and Console stores no relay secret.
    // An open (loopback) relay: no tokens at all.
    const relay = await createTestRelay();
    const link = await connectRelay(supervisor, { url: relay.url, serve: { name: "contract" } });
    const offer = await link.server.pair({ role, relayUrl: relay.url });
    expect(offer.link).not.toMatch(/[#&]t=/);
    const client = await pair(offer.link, {
      identity: await createIdentity(),
      store: memoryPairedDaemonStore(),
      name: "Console",
      transports: () => [relayTransport(relay.url, link.hub, { WebSocket: WebSocket as never })],
    });
    return {
      transport: ClientTransport.of(client),
      close: async () => {
        await link.close();
        await relay.close();
      },
    };
  },
  supervisor,
  PRE_ROUND_2_DAEMON,
);
