import fs from "node:fs";
import { callTool, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const agent = () =>
  fakeRunner("agent", [say("checking"), callTool("Bash", { command: "ls" }, { approval: true }), say("done"), exit(0)]);

describe("createTestConsole (DESIGN 16)", () => {
  it("answers a daemon approval from the inbox with a receipt", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [agent()] }));
    const dana = await tc.as("dana", "controller");
    const session = await daemon.start("agent", {});
    await expect(tc.inbox).toHaveItem({ action: { tool_name: "Bash" } });
    const item = (await dana.inbox.first())!;
    expect(item.source).toEqual({ kind: "daemon", id: daemon.daemon_id, name: "in-process" });
    expect(item.session?.session_id).toBe(session.id);
    const result = await item.approve({ reason: "looks fine" });
    expect(result.outcome).toBe("decided");
    expect(result.item.status).toBe("approved");
    await expect(tc.receipts).toHaveReceipt("approval_response", { answer: "approve", by: "console:dana" });
    await expect(tc.receipts).toHaveReceipt("approval_decided", { status: "approved" });
    const final = await session.result();
    expect(final.status).toBe("exited");
    const verified = await dana.receipts.verify();
    expect(verified.ok).toBe(true);
    // A repeat of the same answer returns the first outcome; a second user loses to the first.
    expect((await item.approve({ reason: "looks fine" })).outcome).toBe("decided");
    const sam = await tc.as("sam", "controller");
    await expect(sam.inbox.answer(item.key, { answer: "deny", digest: item.digest })).rejects.toMatchObject({
      code: "console.not_answerable",
    });
  });

  it("answers a HITL gate's approval through the webhook channel", async () => {
    await using tc = await createTestConsole();
    const { gate, source_id } = await tc.gate({
      // A named approver on the console channel: HITL's implicit `default` approver does not accept the webhook
      // channel's namespaced reviewers (`webhook:console:<by>`), reported to the HITL lead.
      policy: {
        approvers: { ops: { channel: "console" } },
        rules: { refunds: { ask: "issue_refund", approver: "ops", reason: "Refunds need a human" } },
      },
    } as never);
    const issueRefund = gate.tool({
      name: "issue_refund",
      input_schema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      execute: async ({ amount }: { amount: number }) => `refunded ${amount}`,
    } as never) as unknown as (args: { amount: number }) => Promise<string>;
    const running = issueRefund({ amount: 900 });
    await expect(tc.inbox).toHaveItem({
      source: { kind: "hitl", id: source_id },
      action: { tool_name: "issue_refund" },
    });
    const ops = await tc.as("ops", "controller");
    const item = (await ops.inbox.first())!;
    expect(item.reason).toEqual({ text: "Refunds need a human", from: "policy" });
    const answered = await item.approve();
    expect(answered.error).toBeUndefined();
    expect(answered.outcome).toMatch(/decided|accepted/);
    await tc.advance(1000);
    await expect(running).resolves.toBe("refunded 900");
  });
});

/** HITL 4281fe3 maps `webhook:<channel>:<by>` to its channel; older dists only knew the namespace. */
const hitlMapsWebhookChannel = (() => {
  try {
    const dir = new URL("../node_modules/@viewportai/hitl/dist/", import.meta.url);
    return fs
      .readdirSync(dir)
      .some((f) => f.endsWith(".js") && fs.readFileSync(new URL(f, dir), "utf8").includes("identityChannel"));
  } catch {
    return false;
  }
})();

describe("HITL reviewer identity through the console channel", () => {
  const refund = (gate: Awaited<ReturnType<Awaited<ReturnType<typeof createTestConsole>>["gate"]>>["gate"]) =>
    gate.tool({
      name: "issue_refund",
      input_schema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      execute: async ({ amount }: { amount: number }) => `refunded ${amount}`,
    } as never) as unknown as (args: { amount: number }) => Promise<string>;

  it.skipIf(!hitlMapsWebhookChannel)(
    "zero config: the implicit default approver accepts a Console answer",
    async () => {
      await using tc = await createTestConsole();
      const { gate } = await tc.gate({ policy: { rules: { refunds: { ask: "issue_refund" } } } } as never);
      const running = refund(gate)({ amount: 10 });
      await expect(tc.inbox).toHaveItem({ action: { tool_name: "issue_refund" } });
      const ops = await tc.as("ops", "controller");
      const answered = await (await ops.inbox.first())!.approve();
      expect(answered.error).toBeUndefined();
      await tc.advance(1000);
      await expect(running).resolves.toBe("refunded 10");
    },
  );

  it("a Console user named like another channel's member is still not that member", async () => {
    await using tc = await createTestConsole();
    const { gate } = await tc.gate({
      policy: {
        approvers: { finance: { channel: "console", members: ["slack:U1"] } },
        rules: { refunds: { ask: "issue_refund", approver: "finance" } },
      },
    } as never);
    void refund(gate)({ amount: 10 }).catch(() => {});
    await expect(tc.inbox).toHaveItem({ action: { tool_name: "issue_refund" } });
    const impostor = await tc.as("slack:U1", "controller");
    const answered = await (await impostor.inbox.first())!.approve();
    expect(answered.outcome).toBe("rejected");
    expect(answered.error?.code).toBe("hitl.not_a_member");
  });
});
