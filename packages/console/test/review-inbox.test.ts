import { standardWebhookHeaders } from "@viewportai/hitl/crypto";
import { describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";

/** Regression test for the final adversarial review: M6 (inbox paging and counts under tenant scope). */
describe("review: inbox pages and counts are tenant-scoped in the query (M6)", () => {
  it("fills a page with visible items and counts only visible ones", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const { source, webhook } = await admin.sources.add({ kind: "hitl", name: "g", protocol: "webhook" });
    // 30 globex items first in expiry order, then 3 acme items.
    let n = 0;
    for (const [tenant, count, minute] of [
      ["globex", 30, 10],
      ["acme", 3, 20],
    ] as const)
      for (let i = 0; i < count; i++) {
        const body = JSON.stringify({
          type: "approval.requested",
          data: {
            approval_id: `apr_${++n}`,
            tool: "t",
            args: {},
            args_digest: `sha256:${"a".repeat(64)}`,
            digest: `sha256:${"b".repeat(64)}`,
            approver: "a",
            tenant,
            expires_at: `2026-01-01T00:${minute + Math.floor(i / 60)}:${String(i % 60).padStart(2, "0")}.000Z`,
          },
        });
        const headers = await standardWebhookHeaders(webhook!.secret, `m${n}`, Math.floor(tc.clock.now() / 1000), body);
        await tc.fetch(`/hooks/hitl/${source.id}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        });
      }
    const acme = await tc.as("acme", "viewer", { tenants: ["acme"] });
    const page = await acme.request<{ items: { tenant: string }[]; counts: Record<string, number> }>(
      "GET",
      "/api/v1/inbox",
      { query: { limit: 2 } },
    );
    expect(page.items.map((i) => i.tenant)).toEqual(["acme", "acme"]);
    expect(page.counts).toEqual({ [source.id]: 3 });
    const first = await admin.request<{ items: { key: string }[]; next: string | null }>("GET", "/api/v1/inbox", {
      query: { limit: 20 },
    });
    expect(first.items).toHaveLength(20);
    const second = await admin.request<{ items: { key: string }[]; next: string | null }>("GET", "/api/v1/inbox", {
      query: { limit: 20, after: first.next! },
    });
    expect(second.items).toHaveLength(13);
    expect(second.next).toBeNull();
    expect(new Set([...first.items, ...second.items].map((i) => i.key)).size).toBe(33);
    const globexOnly = await admin.request<{ counts: Record<string, number> }>("GET", "/api/v1/inbox", {
      query: { tenant: "globex" },
    });
    expect(globexOnly.counts).toEqual({ [source.id]: 30 });
  });
});
