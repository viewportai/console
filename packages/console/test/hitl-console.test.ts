import { standardWebhookHeaders } from "@viewportai/hitl/crypto";
import { describe, expect, it } from "vitest";
import { createTestConsole, TEST_CONSOLE_URL, type TestConsole, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

/** HITL's console channel (H4 to H7) end to end, as HITL's examples/ts/console-review runs it. */
const policy = {
  approvers: { ops: { channel: "console" } },
  rules: { refunds: { ask: "issue_refund", approver: "ops", edits: true, reason: "Refunds need a human" } },
};

async function setup(tc: TestConsole, options: Record<string, unknown> = {}) {
  const { gate, source_id } = await tc.gate({ policy, ...options } as never);
  const refund = gate.tool({
    name: "issue_refund",
    input_schema: { type: "object", properties: { amount: { type: "number" }, card: { type: "string" } } },
    execute: async (args: { amount: number }) => `refunded ${args.amount}`,
  } as never) as unknown as (args: Record<string, unknown>) => Promise<string>;
  return { gate, source_id, refund };
}

describe("HITL console channel (H4, H5, H6, H7)", () => {
  it("delivers, answers with an Ed25519-signed review, and refuses a review forged with the delivery secret", async () => {
    await using tc = await createTestConsole();
    const { gate, source_id, refund } = await setup(tc);
    const running = refund({ amount: 900 });
    await expect(tc.inbox).toHaveItem({ source: { kind: "hitl", id: source_id }, status: "pending" });
    const item = tc.inbox.items()[0]!;
    // A reader of the app's env holds the delivery secret, not Console's key: its review is refused.
    const secret = new URL((await tc.app.services.sources.hitl(source_id))!.reply_url!);
    const target = (await tc.app.services.sources.hitl(source_id))!;
    const forged = JSON.stringify({
      type: "approval.review",
      data: { approval_id: item.approval_id, answer: "approve", by: "eve", digest: item.digest },
    });
    const forgedHeaders = await standardWebhookHeaders(
      target.secret,
      "msg_forged",
      Math.floor(tc.clock.now() / 1000),
      forged,
    );
    const handler = gate.webhooks({ basePath: "/hitl" });
    const refused = await handler(new Request(secret, { method: "POST", headers: forgedHeaders, body: forged }));
    expect(refused.status).toBe(401);
    expect((await gate.get(item.approval_id))?.status).toBe("pending");
    const dana = await tc.as("dana", "controller");
    const result = await (await dana.inbox.get(item.key)).approve({ reason: "ok" });
    expect(result.outcome).toBe("decided");
    expect((await gate.get(item.approval_id))?.decided_by).toBe("console:dana");
    await tc.advance(1000);
    await expect(running).resolves.toBe("refunded 900");
    await expect(tc.receipts).toHaveReceipt("approval_decided", { status: "approved", by: "console:dana" });
  });

  it("reads the gate's status (Console pulls) and the gate recovers an answer whose POST was lost (gate pulls)", async () => {
    await using tc = await createTestConsole();
    const { gate, source_id, refund } = await setup(tc);
    void refund({ amount: 5 }).catch(() => {});
    await expect(tc.inbox).toHaveItem({ source: { id: source_id }, status: "pending" });
    const item = tc.inbox.items()[0]!;
    expect(await tc.app.services.inbox.pullHitlStatus(source_id, item.approval_id)).toBe(true);
    expect(await tc.app.services.inbox.pullHitlStatus("hsrc_unknown", item.approval_id)).toBe(false);
    // The gate decides elsewhere and its approval.decided callback is lost; Console's sweep still learns it.
    const approval = (await gate.get(item.approval_id))!;
    tc.dropNext(TEST_CONSOLE_URL, 5);
    await gate
      .respond(item.approval_id, { answer: "deny", by: "console:ops", digest: approval.action_digest } as never)
      .catch(() => {});
    expect(tc.inbox.items()[0]?.status).toBe("pending");
    await tc.app.services.inbox.sweepHitl();
    await until(() => tc.inbox.items()[0]?.status === "denied" || undefined);
    tc.dropNext(TEST_CONSOLE_URL, 0);

    // A second approval: Console's review POST is lost; the gate's sweep pulls it from Console, signed by Console.
    const second = refund({ amount: 7 });
    const next = await until(() => tc.inbox.items().find((i) => i.status === "pending"));
    tc.dropNext(new URL((await tc.app.services.sources.hitl(source_id))!.reply_url!).origin);
    const dana = await tc.as("dana", "controller");
    const sent = await (await dana.inbox.get(next.key)).approve();
    expect(sent.outcome).toBe("sending");
    expect((await gate.get(next.approval_id))?.status).toBe("pending");
    expect(await gate.sweep()).toBe(1);
    expect((await gate.get(next.approval_id))?.status).toBe("approved");
    await tc.advance(1000);
    await expect(second).resolves.toBe("refunded 7");
  });

  it("offers edits only when the gate says nothing was redacted (H6)", async () => {
    await using tc = await createTestConsole();
    const plain = await setup(tc);
    void plain.refund({ amount: 3 }).catch(() => {});
    const open = await until(() => tc.inbox.items()[0]);
    expect(open).toMatchObject({ redacted: false, can_edit: true });
    await using tc2 = await createTestConsole();
    const masked = await setup(tc2, { redact: (args: Record<string, unknown>) => ({ ...args, card: "****" }) });
    void masked.refund({ amount: 3, card: "4242" }).catch(() => {});
    const hidden = await until(() => tc2.inbox.items()[0]);
    expect(hidden).toMatchObject({ redacted: true, can_edit: false });
  });
});

describe("one person counts once per approval (hitl 2dacaa5)", () => {
  it("blocks a user's second delivery of the same approval; two different users satisfy two approvers", async () => {
    await using tc = await createTestConsole();
    const { gate } = await tc.gate({
      policy: {
        approvers: { finance: { channel: "console" }, legal: { channel: "console" } },
        rules: { refunds: { ask: "issue_refund", approver: ["finance", "legal"] } },
      },
    } as never);
    const refund = gate.tool({
      name: "issue_refund",
      input_schema: { type: "object", properties: { amount: { type: "number" } } },
      execute: async (args: { amount: number }) => `refunded ${args.amount}`,
    } as never) as unknown as (args: Record<string, unknown>) => Promise<string>;
    const running = refund({ amount: 50 });
    await until(() => (tc.inbox.items().length === 2 ? true : undefined));
    const dana = await tc.as("dana", "controller");
    const [first, second] = await dana.inbox.list({ status: "pending" });
    expect((await first!.approve()).outcome).toBe("accepted");
    const sibling = await dana.inbox.get(second!.key);
    expect(sibling).toMatchObject({ answerable: false, blocked: { code: "answered_by_you" } });
    await expect(sibling.approve()).rejects.toMatchObject({
      code: "console.not_answerable",
      details: { blocked: "answered_by_you" },
    });
    const sam = await tc.as("sam", "controller");
    expect((await sam.inbox.get(second!.key)).answerable).toBe(true);
    expect((await (await sam.inbox.get(second!.key)).approve()).outcome).toBe("decided");
    await tc.advance(1000);
    await expect(running).resolves.toBe("refunded 50");
  });
});

describe("HITL default secret redaction (hitl 0e7a817)", () => {
  it("shows a masked secret as HITL marks it ([redacted <digest>]), unchanged by Console, and offers no edit", async () => {
    await using tc = await createTestConsole();
    const { refund } = await setup(tc);
    void refund({ amount: 3, token: "tok_123456" }).catch(() => {});
    const item = await until(() => tc.inbox.items()[0]);
    expect(item).toMatchObject({ redacted: true, can_edit: false });
    expect((item.action.args as { token: string }).token).toMatch(/^\[redacted( [a-z0-9]+:[0-9a-f]+)?\]$/);
  });
});
