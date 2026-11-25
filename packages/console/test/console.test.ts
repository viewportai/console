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
