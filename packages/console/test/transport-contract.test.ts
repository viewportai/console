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
import WebSocket from "ws";
import { ClientTransport } from "../src/daemons/client-network.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { parsePairLink } from "../src/pairing/link.js";
import { loadOrCreateIdentity, memoryVault } from "../src/store/identity.js";
import { contractRunners, describeDaemonTransport } from "../src/testing/transport-contract.js";

const supervisor = () => createTestSupervisor({ runners: contractRunners() });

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
);

describeDaemonTransport(
  "daemon client over the relay (createTestRelay)",
  async ({ supervisor, role }) => {
    const relay = await createTestRelay({
      daemonTokens: ["daemon-token-0123456789"],
      viewerTokens: ["viewer-token-0123456789"],
    });
    const link = await connectRelay(supervisor, {
      url: relay.url,
      token: "daemon-token-0123456789",
      viewerToken: "viewer-token-0123456789",
      serve: { name: "contract" },
    });
    const offer = await link.server.pair({ role, relayUrl: relay.url });
    const client = await pair(offer.link, {
      identity: await createIdentity(),
      store: memoryPairedDaemonStore(),
      name: "Console",
      transports: () => [
        relayTransport(relay.url, link.hub, { token: "viewer-token-0123456789", WebSocket: WebSocket as never }),
      ],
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
);
