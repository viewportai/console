// Verify a HITL receipt chain in Console (DESIGN 8): register a gate's receipts file, verify it, then tamper one
// byte in a copy and see Console report the break at the exact entry. Keyless: receipts written with HITL's own log.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { fileReceipts, ReceiptLog } from "@viewportai/hitl";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-receipts-"));
const original = path.join(dir, "receipts.jsonl");
// A short chain, as a gate writes it: a request, a review, the decision.
const log = new ReceiptLog(fileReceipts(original));
await log.append({ kind: "approval_requested", approval_id: "apr_1", by: "agent:support" });
await log.append({ kind: "approval_response", approval_id: "apr_1", answer: "approve", by: "console:dana" });
await log.append({ kind: "approval_decided", approval_id: "apr_1", status: "approved", by: "console:dana" });

// #region tamper
const tampered = path.join(dir, "tampered.jsonl");
const lines = fs.readFileSync(original, "utf8").split("\n");
lines[1] = lines[1]!.replace("console:dana", "console:dane"); // one byte, in entry 2
fs.writeFileSync(tampered, lines.join("\n"));
// #endregion

const app = await createConsole({ home: false });
try {
  // #region verify
  const good = await app.sources.add({ kind: "receipts", path: original, name: "refunds" });
  const bad = await app.sources.add({ kind: "receipts", path: tampered, name: "refunds-copy" });
  const intact = await app.services.receipts.verify(good.source.id, app.services.system);
  const broken = await app.services.receipts.verify(bad.source.id, app.services.system);
  console.log(`refunds:      verified ${intact.count} entries, head ${intact.head?.digest}`);
  console.log(`refunds-copy: broken at seq ${broken.error?.seq}: ${broken.error?.reason}`);
  console.log("Verify it yourself:", intact.command);
  // #endregion
  assert.equal(intact.ok, true);
  assert.equal(broken.ok, false);
  assert.equal(broken.error?.seq, 2);
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
