// Route a Viewport HITL gate's approvals to Console with one environment variable (DESIGN 6.1):
// the gate delivers HMAC-signed requests, Console answers with Ed25519-signed reviews only Console can make, the
// gated tool runs with the approved args, and both receipt chains verify. Mirrors HITL's console-review example.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { connect } from "@viewportai/console/client";
import { fileReceipts, Gate, verifyReceipts } from "@viewportai/hitl";
import { consoleChannel } from "@viewportai/hitl/console";

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-hitl-"));
const app = await createConsole({ home: false });
const listening = await app.listen({ port: 0 });
// The gated app serves `gate.webhooks()`; Console posts its reviews there.
const gateServer = http.createServer();
await new Promise<void>((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
const gateUrl = `http://127.0.0.1:${(gateServer.address() as AddressInfo).port}`;

try {
  // #region source
  // An admin registers the gate once (`viewport-console sources add hitl --name refunds --reply-url ...`).
  const added = await app.sources.add({ kind: "hitl", name: "refunds", reply_url: `${gateUrl}/hitl/console` });
  const consoleUrl =
    "console_url" in (added.credentials ?? {}) ? (added.credentials as { console_url: string }).console_url : "";
  process.env.VIEWPORT_HITL_CONSOLE_URL = consoleUrl; // the one setting the gated app needs, shown once
  // #endregion

  // #region gate
  const gate = new Gate(
    { rules: { refunds: { ask: "issue_refund", reason: "Refunds need a human" } } },
    {
      channels: [consoleChannel()],
      receipts: path.join(workdir, "gate-receipts.jsonl"),
      // Runs before args are stored or delivered; digests still cover the real args. A `[redacted]` marker lets every
      // card say which value is hidden.
      redact: (args) => ({ ...(args as Record<string, unknown>), card: "[redacted]" }),
    },
  );
  const issueRefund = gate.tool({
    name: "issue_refund",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" }, card: { type: "string" } },
      required: ["order_id", "amount"],
    },
    execute: async ({ order_id, amount }) => `Refunded $${amount} on ${order_id}`,
  });
  // #endregion
  const handler = gate.webhooks({ basePath: "/hitl" });
  gateServer.on("request", async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
    const response = await handler(new Request(`${gateUrl}${req.url}`, { method: req.method, headers, body }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });

  // #region answer
  const refund = issueRefund({ order_id: "A-1002", amount: 900, card: "4242 4242 4242 4242" }); // waits for a human
  const { token } = await app.tokens.create("finance-bot", ["read", "approve"]);
  const vc = await connect({ url: listening.url, token });
  for await (const item of vc.inbox.watch()) {
    // Answer only this gate's refund; any other item (another gate, daemon or tool) waits for a person.
    if (item.source.id !== added.source.id || item.action.tool_name !== "issue_refund") continue;
    console.log(
      `${item.source.name}: ${item.action.tool_name}`,
      JSON.stringify(item.action.args),
      `(${item.reason?.text})`,
    );
    console.log("Hidden by the", item.hidden_by, item.hidden, "| edit offered:", item.can_edit);
    assert.deepEqual(item.hidden, { count: 1, paths: ["card"] });
    assert.equal(item.can_edit, false);
    // Approving without seeing a value is an explicit choice: without acknowledgeHidden, Console refuses (409).
    console.log("Answer:", (await item.approve({ acknowledgeHidden: true })).outcome);
    break;
  }
  console.log("Tool result:", await refund);
  // #endregion

  // #region verify
  const consoleChain = await vc.receipts.verify();
  const gateChain = await verifyReceipts(fileReceipts(path.join(workdir, "gate-receipts.jsonl")).read());
  console.log(`Console chain: ${consoleChain.ok ? "verified" : "broken"} (${consoleChain.count} entries)`);
  console.log(`Gate chain:    ${gateChain.ok ? "verified" : "broken"} (${gateChain.count} entries)`);
  // #endregion
  assert.match(consoleUrl, /^http:\/\/hsrc_[^:]+:whsec_.+@127\.0\.0\.1:\d+\?k=whpk_/);
  assert.equal(await refund, "Refunded $900 on A-1002");
  assert.equal(consoleChain.ok, true);
  assert.equal(gateChain.ok, true);
} finally {
  await app.close();
  gateServer.close();
  fs.rmSync(workdir, { recursive: true, force: true });
}
