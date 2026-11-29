import { callTool, createTestSupervisor, exit, fakeRunner } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole, until } from "../src/testing/index.js";

/** The daemon records Console's peer as the decider; the item also says which person answered, and why. */
describe("who decided an inbox item", () => {
  it("carries the Console user and the typed reason on a daemon decision", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({
        runners: [fakeRunner("agent", [callTool("Bash", { command: "npm publish" }, { approval: true }), exit(0)])],
        clock: tc.clock,
      }),
    );
    await daemon.start("agent");
    const item = await until(() => tc.inbox.items()[0]);
    const dana = await tc.as("dana", "controller");
    await dana.inbox.answer(item.key, { answer: "approve", digest: item.digest, reason: "Release checklist done" });
    const decided = await until(() => {
      const it = tc.inbox.items().find((i) => i.key === item.key);
      return it?.decision ? it : undefined;
    });
    expect(decided.decision).toMatchObject({
      answer: "approve",
      person: "console:dana",
      reason: "Release checklist done",
    });
    expect(decided.decision?.by).toMatch(/^peer:vpp_/);
  });

  it("carries the token on a HITL decision answered through Console", async () => {
    await using tc = await createTestConsole();
    const { gate } = await tc.gate({ policy: { rules: { r: { ask: "refund" } } } } as never);
    const ask = gate.authorize({ tool: "refund", args: { amount: 9 }, call_id: "c1" }, { wait: false } as never);
    await ask;
    const item = await until(() => tc.inbox.items()[0]);
    const bot = await tc.token("bot", ["read", "approve"]);
    await bot.inbox.answer(item.key, { answer: "deny", digest: item.digest, reason: "Not today" });
    const decided = await until(() => {
      const it = tc.inbox.items().find((i) => i.key === item.key);
      return it?.decision ? it : undefined;
    });
    expect(decided.decision).toMatchObject({ answer: "deny", person: "console:token:bot", reason: "Not today" });
  });
});

describe("a decision names a Console person only when that person's answer decided it", () => {
  it("names nobody when the answer was never delivered, or when someone else decided", async () => {
    await using tc = await createTestConsole();
    const { gate, source_id } = await tc.gate({ policy: { rules: { r: { ask: "refund" } } } } as never);
    await gate.authorize({ tool: "refund", args: { amount: 9 }, call_id: "c1" }, { wait: false } as never);
    const item = await until(() => tc.inbox.items()[0]);
    const target = (await tc.app.services.sources.hitl(source_id))!;
    // The gate cannot be reached: Console's answer is queued, not delivered.
    tc.dropNext(new URL(target.reply_url!).origin);
    const bot = await tc.token("bot", ["read", "approve"]);
    await bot.inbox.answer(item.key, { answer: "approve", digest: item.digest, reason: "fine" }).catch(() => {});
    const decide = (by: string) =>
      tc.app.services.inbox.decideHitl(source_id, {
        approval_id: item.approval_id,
        status: "approved",
        decided_by: by,
        decided_at: new Date(tc.clock.now()).toISOString(),
      } as never);
    decide("console:token:bot");
    expect(tc.inbox.items().find((i) => i.key === item.key)?.decision?.person).toBeUndefined();
    decide("slack:U1");
    const after = tc.inbox.items().find((i) => i.key === item.key)?.decision;
    expect(after?.by).toBe("slack:U1");
    expect(after?.person).toBeUndefined();
  });
});

describe("a decision by console:A", () => {
  it("never names B, even when B's answer is the one delivered", async () => {
    await using tc = await createTestConsole();
    const { gate, source_id } = await tc.gate({ policy: { rules: { r: { ask: "refund" } } } } as never);
    await gate.authorize({ tool: "refund", args: { amount: 9 }, call_id: "c9" }, { wait: false } as never);
    const item = await until(() => tc.inbox.items()[0]);
    const bot = await tc.token("bot", ["read", "approve"]);
    await bot.inbox.answer(item.key, { answer: "approve", digest: item.digest });
    await until(() => tc.inbox.items().find((i) => i.key === item.key)?.decision);
    tc.app.services.inbox.decideHitl(source_id, {
      approval_id: item.approval_id,
      status: "approved",
      decided_by: "console:someone-else",
      decided_at: new Date(tc.clock.now()).toISOString(),
    } as never);
    const decision = tc.inbox.items().find((i) => i.key === item.key)?.decision;
    expect(decision?.by).toBe("console:someone-else");
    expect(decision?.person).toBeUndefined();
  });
});
