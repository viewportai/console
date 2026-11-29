// Answer a daemon's tool-call approval from Console's inbox (DESIGN 6): the agent asks before running a tool, the
// approval lands in the inbox, a script approves it through `connect()`, the session continues, and Console's
// receipt chain verifies. Keyless: a scripted agent over a real daemon on Direct.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { connect } from "@viewportai/console/client";
import { createSupervisor } from "@viewportai/daemon";
import { serve } from "@viewportai/daemon/server";
import { callTool, exit, fakeRunner, say } from "@viewportai/daemon/testing";

const supervisor = createSupervisor({
  runners: [
    fakeRunner("agent", [
      say("Publishing the fixed package."),
      callTool("Bash", { command: "npm publish --access public" }, { approval: true }),
      say("Published."),
      exit(0),
    ]),
  ],
});
const daemon = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "build-box" });
const app = await createConsole({ home: false });
// The agent's own working folder: it may write anywhere under its cwd, so never Console's checkout.
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-agent-"));

try {
  const { daemon: paired } = await app.daemons.pair((await daemon.pair({ role: "controller" })).link);
  const listening = await app.listen({ port: 0 });
  // An operator token starts the session; the bot's token can only read and answer approvals. A token may answer
  // only when an admin gave it the `approve` scope (DESIGN 1.4).
  const operator = await connect({
    url: listening.url,
    token: (await app.tokens.create("ops", ["read", "control"])).token,
  });
  const token = (await app.tokens.create("release-bot", ["read", "approve"])).token;
  const session = await operator.sessions.start(paired.daemon_id, { runner: "agent", cwd: workdir });

  // #region answer
  const vc = await connect({ url: listening.url, token });
  for await (const item of vc.inbox.watch()) {
    // Answer only the call this bot exists for; any other item (another session, daemon or gate) waits for a person.
    if (item.session?.session_id !== session.id || item.action.tool_name !== "Bash") continue;
    console.log(`${item.source.name} asks: ${item.action.tool_name}`, JSON.stringify(item.action.args));
    const result = await item.approve({ reason: "Release checklist done" });
    console.log("Answer:", result.outcome, result.item.status, "by", result.item.decision?.by);
    break;
  }
  // #endregion

  // #region verify
  const final = await until(async () => {
    const { session: s } = await vc.sessions.get(session.daemon_id, session.id);
    return s.status === "exited" ? s : undefined;
  });
  const receipts = await vc.receipts.list();
  const verified = await vc.receipts.verify();
  console.log("Session", final.status, "| receipts:", receipts.map((r) => r.kind).join(", "));
  console.log(`Verified ${verified.count} entries, head ${verified.head?.digest}`);
  // #endregion
  assert.equal(final.status, "exited");
  assert.ok(receipts.some((r) => r.kind === "approval_response" && r.by === "console:token:release-bot"));
  assert.ok(receipts.some((r) => r.kind === "approval_decided" && r.status === "approved"));
  assert.equal(verified.ok, true);
} finally {
  await app.close();
  await daemon.close();
  await supervisor.close();
  fs.rmSync(workdir, { recursive: true, force: true });
}

async function until<T>(check: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}
