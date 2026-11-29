// Pair the daemon running on this machine (DESIGN 4.5): Console reads the daemon's owner token, opens its local
// Unix socket, asks for a single-use offer, checks the key against `hello`, and redeems it over Direct. Then a
// scripted agent's session streams through Console's live API. Keyless: a fake runner, no model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { connect } from "@viewportai/console/client";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";

// #region daemon
// A daemon with a home (its token and local socket live there) and a Direct endpoint on a free port.
const daemonHome = fs.mkdtempSync(path.join(os.tmpdir(), "vpd-"));
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-agent-"));
const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [say("hello from the agent"), exit(0)])] });
const daemon = await serve(supervisor, {
  home: daemonHome,
  direct: { host: "127.0.0.1", port: 0 },
  name: "this-machine",
});
// #endregion

try {
  // #region pair
  const app = await createConsole({
    home: false, // in memory for the example; the CLI uses ~/.viewport/console
    config: { daemon: { home: daemonHome, local_direct_url: daemon.directUrl } },
  });
  const listening = await app.listen({ port: 0 });
  const paired = await app.daemons.pairLocal();
  console.log("Paired", paired.daemon.name, paired.daemon_fingerprint.join(" "), paired.daemon.role);
  // #endregion

  try {
    // #region stream
    const { token } = await app.tokens.create("example", ["read", "control"]);
    const vc = await connect({ url: listening.url, token });
    // The agent's own working folder: it may write anywhere under its cwd, so never Console's checkout.
    const session = await vc.sessions.start(paired.daemon.daemon_id, { runner: "agent", cwd: workdir });
    const live = await vc.live();
    const stream = await live.subscribe({ topic: "session", daemon_id: session.daemon_id, session_id: session.id });
    const said: string[] = [];
    for await (const message of stream) {
      if (message.type !== "event") continue;
      if (message.event.type === "message") said.push(message.event.content);
      if (message.event.type === "status" && message.event.status === "exited") break;
    }
    live.close();
    console.log("Agent said:", said.join(" "));
    // #endregion
    assert.equal(paired.daemon.role, "controller");
    assert.deepEqual(said, ["hello from the agent"]);
  } finally {
    await app.close();
  }
} finally {
  await daemon.close();
  await supervisor.close();
  fs.rmSync(daemonHome, { recursive: true, force: true });
  fs.rmSync(workdir, { recursive: true, force: true });
}
