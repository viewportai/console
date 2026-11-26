import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileReceipts, ReceiptLog } from "@viewportai/hitl";
import { describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";

/** Regression test for the final adversarial review: receipts paging across chains (LOW). */
describe("review: receipts page across chains with a stable cursor", () => {
  it("returns every receipt of every chain exactly once, page by page, and never stops early", async () => {
    const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpc-receipts-"));
    try {
      await using tc = await createTestConsole();
      const file = path.join(dir, "receipts.jsonl");
      const log = new ReceiptLog(fileReceipts(file));
      // Interleaved across three chains; seqs collide across chains, and filtered-out receipts sit in between.
      for (let i = 0; i < 9; i++) {
        tc.clock.advance(1000);
        await log.append({ kind: "approval_decided", approval_id: `apr_d${i}`, by: "x" });
        await log.append({ kind: "approval_decided", tenant: "acme", approval_id: `apr_a${i}`, by: "x" });
        await log.append({ kind: "checkpoint", tenant: "acme", by: "ops" });
        await log.append({ kind: "approval_decided", tenant: "globex", approval_id: `apr_g${i}`, by: "x" });
      }
      const admin = await tc.as("ada", "admin");
      const { source } = await admin.sources.add({ kind: "receipts", path: file });
      const seen: string[] = [];
      let after: string | null = null;
      for (let pages = 0; pages < 20; pages++) {
        const page: { receipts: { id: string; approval_id?: string }[]; next: string | null } = await admin.request(
          "GET",
          `/api/v1/sources/${source.id}/receipts`,
          { query: { kind: "approval_decided", limit: 4, ...(after ? { after } : {}) } },
        );
        seen.push(...page.receipts.map((r) => r.approval_id!));
        after = page.next;
        if (!after) break;
      }
      expect(seen).toHaveLength(27);
      expect(new Set(seen).size).toBe(27);
      await expect(
        admin.request("GET", `/api/v1/sources/${source.id}/receipts`, { query: { after: "not-a-cursor" } }),
      ).rejects.toMatchObject({ code: "console.invalid_request" });
      const acme = await admin.request<{ receipts: unknown[] }>("GET", `/api/v1/sources/${source.id}/receipts`, {
        query: { tenant: "acme", after_seq: 16 },
      });
      expect(acme.receipts).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
