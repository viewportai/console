import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReceiptLog } from "@viewportai/hitl";
import { sqlite } from "@viewportai/hitl/sqlite";
import { sampleApproval } from "@viewportai/hitl/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("HITL stores, read-only (H2, H8)", () => {
  it("lists approvals and per-tenant receipt chains through HITL's read-only SQLite store", async () => {
    const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpc-hitl-store-"));
    made.push(dir);
    const file = path.join(dir, "hitl.sqlite");
    const writer = sqlite(file);
    await writer.createOrGet(sampleApproval({ id: "apr_acme", idempotency_key: "k1", tenant: "acme" }));
    await writer.createOrGet(sampleApproval({ id: "apr_globex", idempotency_key: "k2", tenant: "globex" }));
    const log = new ReceiptLog(writer.receipts);
    await log.append({ kind: "checkpoint", by: "ops" });
    await log.append({ kind: "approval_requested", approval_id: "apr_acme", tenant: "acme", by: "agent" });
    await log.append({ kind: "approval_requested", approval_id: "apr_globex", tenant: "globex", by: "agent" });
    await writer.close();

    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const { source } = await admin.sources.add({ kind: "hitl_store", path: file });
    const all = await admin.request<{ approvals: { id: string }[]; next: string | null }>(
      "GET",
      `/api/v1/sources/${source.id}/approvals`,
    );
    expect(all.approvals.map((a) => a.id).sort()).toEqual(["apr_acme", "apr_globex"]);
    const acme = await tc.as("acme", "viewer", { tenants: ["acme"] });
    const scoped = await acme.request<{ approvals: { id: string }[] }>("GET", `/api/v1/sources/${source.id}/approvals`);
    expect(scoped.approvals.map((a) => a.id)).toEqual(["apr_acme"]);
    const filtered = await acme.request<{ approvals: unknown[] }>("GET", `/api/v1/sources/${source.id}/approvals`, {
      query: { tenant: "globex" },
    });
    expect(filtered.approvals).toEqual([]);
    expect((await admin.sources.receipts(source.id)).map((r) => r.approval_id ?? null).sort()).toEqual(
      ["apr_acme", "apr_globex", null].sort(),
    );
    expect((await acme.sources.receipts(source.id)).map((r) => r.tenant)).toEqual(["acme"]);
    const verify = await admin.sources.verify(source.id);
    expect(verify.chains.map((c) => [c.chain, c.ok])).toEqual([
      [null, true],
      ["acme", true],
      ["globex", true],
    ]);
    const asReceipts = await admin.sources.add({ kind: "receipts", store: file, name: "same-store" });
    expect((await admin.sources.verify(asReceipts.source.id)).ok).toBe(true);
    // Read-only: Console's reader never changes the store.
    const before = fs.statSync(file).size;
    await admin.request("GET", `/api/v1/sources/${source.id}/approvals`);
    expect(fs.statSync(file).size).toBe(before);
  });
});
