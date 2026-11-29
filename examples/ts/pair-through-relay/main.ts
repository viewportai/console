// Pair a daemon on another machine through a relay (DESIGN 4.2): the daemon registers its hub on the relay and
// prints a link; Console shows both fingerprints in groups of 4, redeems the link over the relay, and streams a
// session. The relay only routes ciphertext. Keyless: an in-process relay and a fake runner.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { connect } from "@viewportai/console/client";
import { connectRelay } from "@viewportai/daemon/relay";
import { createTestRelay, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";

// #region daemon
const relay = await createTestRelay(); // open, loopback; a real relay asks for tokens
const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [say("over the relay"), exit(0)])] });
const hub = await connectRelay(supervisor, { url: relay.url, serve: { name: "build-box" } });
const offer = await hub.server.pair({ role: "controller", relayUrl: relay.url }); // what `viewport-daemon pair --role controller --relay` prints
// #endregion

const app = await createConsole({ home: false });
// The agent's own working folder: it may write anywhere under its cwd, so never Console's checkout.
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-agent-"));
try {
  // #region confirm
  const preview = await app.daemons.preview(offer.link); // parsed locally, no network
  console.log("Name (from the link, unverified) ", preview.name);
  console.log("Daemon fingerprint               ", preview.daemon_fingerprint.join(" "));
  console.log("This Console                     ", preview.console_fingerprint.join(" "));
  console.log("Reach it via                     ", preview.targets.relay);
  // #endregion

  // #region pair
  const paired = await app.daemons.pair(offer.link);
  console.log("Paired over the", app.services.hub.state(paired.daemon.daemon_id));
  // #endregion

  // #region stream
  const listening = await app.listen({ port: 0 });
  const { token } = await app.tokens.create("example", ["read", "control"]);
  const vc = await connect({ url: listening.url, token });
  const session = await vc.sessions.start(paired.daemon.daemon_id, { runner: "agent", cwd: workdir });
  await until(async () => (await vc.sessions.get(session.daemon_id, session.id)).session.status === "exited");
  const { events } = await vc.sessions.events(session.daemon_id, session.id);
  const said = events.flatMap((e) => (e.event.type === "message" ? [e.event.content] : []));
  console.log("Agent said:", said.join(" "));
  // #endregion
  assert.equal(preview.daemon_fingerprint.length, 7);
  assert.equal(preview.daemon_id, paired.daemon.daemon_id);
  assert.deepEqual(said, ["over the relay"]);
} finally {
  await app.close();
  await hub.close();
  await relay.close();
  await supervisor.close();
  fs.rmSync(workdir, { recursive: true, force: true });
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}
