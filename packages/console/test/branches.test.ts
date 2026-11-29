import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callTool,
  createTestSupervisor,
  exit,
  fakeRunner,
  output,
  say,
  waitForInput,
} from "@viewportai/daemon/testing";
import { standardWebhookHeaders } from "@viewportai/hitl/crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole, TEST_CONSOLE_URL, type TestConsole, testSessionCwd, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const gated = () =>
  fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), say("after"), exit(0)]);
const chat = () => fakeRunner("chat", [say("hi"), waitForInput(), output("o\n"), exit(0)]);

async function withDaemon(tc: TestConsole) {
  const supervisor = createTestSupervisor({ runners: [gated(), chat()], clock: tc.clock });
  const daemon = await tc.pairDaemon(supervisor);
  return { supervisor, daemon };
}

describe("daemon answer outcomes", () => {
  it("deny decides; a changed action is refused by the daemon and the item asks again", async () => {
    await using tc = await createTestConsole();
    const { daemon } = await withDaemon(tc);
    await daemon.start("gated", { tenant: "acme" });
    const item = await until(() => tc.inbox.items()[0]);
    const cam = await tc.as("cam", "controller");
    expect((await (await cam.inbox.get(item.key)).deny({ reason: "no" })).item.status).toBe("denied");

    await daemon.start("gated");
    const second = await until(() => tc.inbox.items().find((i) => i.status === "pending"));
    // The stored digest no longer matches what the daemon holds: the daemon refuses, the approval stays open.
    const db = tc.app.services.db;
    const row = db.get<{ item: string }>("SELECT item FROM inbox WHERE key = ?", second.key)!;
    const stale = JSON.parse(row.item);
    const wrong = `sha256:${"1".repeat(64)}`;
    stale.item.digest = wrong;
    db.run("UPDATE inbox SET item = ? WHERE key = ?", JSON.stringify(stale), second.key);
    const result = await cam.inbox.answer(second.key, { answer: "approve", digest: wrong });
    expect(result).toMatchObject({ outcome: "rejected", error: { code: "daemon.approval_action_mismatch" } });
    expect(result.item).toMatchObject({ status: "pending", answerable: false, blocked: { code: "action_changed" } });
  });

  it("an answer that lands after the session ended is rejected and the item is cancelled", async () => {
    await using tc = await createTestConsole();
    const { daemon, supervisor } = await withDaemon(tc);
    const session = await daemon.start("gated");
    const item = await until(() => tc.inbox.items()[0]);
    daemon.faults.pause();
    await supervisor.get(session.id).then((s) => s?.stop());
    const cam = await tc.as("cam", "controller");
    const answering = cam.inbox.answer(item.key, { answer: "approve", digest: item.digest });
    await new Promise((r) => setTimeout(r, 10));
    daemon.faults.resume();
    const result = await answering;
    expect(["rejected", "conflict"]).toContain(result.outcome);
    expect(["cancelled", "denied"]).toContain(result.item.status);
  });

  it("an answer still queued when the approval expires is never sent and assumes nothing", async () => {
    await using tc = await createTestConsole();
    const supervisor = createTestSupervisor({ runners: [gated()], clock: tc.clock, approvalTimeoutMs: 1000 });
    const daemon = await tc.pairDaemon(supervisor);
    await daemon.start("gated");
    const item = await until(() => tc.inbox.items()[0]);
    daemon.faults.pause();
    tc.clock.advance(1000);
    const cam = await tc.as("cam", "controller");
    const answering = cam.inbox.answer(item.key, { answer: "approve", digest: item.digest });
    await new Promise((r) => setTimeout(r, 10));
    daemon.faults.resume();
    const result = await answering;
    expect(result.outcome).toBe("failed");
    expect(result.item.delivery).toMatchObject({ state: "failed", error: { code: "console.source_unreachable" } });
    await expect(tc.receipts).toHaveReceipt("operator_action", { action: "answer_undelivered" });
  });
});

describe("HITL status pull failure paths and decided callbacks", () => {
  it("ignores a gate that errors, signs wrongly, answers non-JSON or another approval", async () => {
    const answers: (() => Response)[] = [];
    await using tc = await createTestConsole({
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).origin === TEST_CONSOLE_URL) return tc.app.fetch(request);
        const next = answers.shift();
        if (!next) throw new TypeError("unreachable");
        return next();
      },
    });
    const admin = await tc.as("ada", "admin");
    const { source, console_url } = await admin.sources.add({
      kind: "hitl",
      name: "g",
      reply_url: "http://gate.test/hitl/console",
    });
    expect(console_url).toBeDefined();
    const secret = (await tc.app.services.sources.hitl(source.id))!.secret;
    const body = JSON.stringify({
      type: "approval.requested",
      data: {
        approval_id: "apr_s",
        tool: "t",
        args: {},
        args_digest: `sha256:${"a".repeat(64)}`,
        digest: `sha256:${"b".repeat(64)}`,
        approver: "a",
        expires_at: "2026-01-01T01:00:00.000Z",
        tenant: "acme",
      },
    });
    await tc.fetch(`/hooks/hitl/${source.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await standardWebhookHeaders(secret, "m1", Math.floor(tc.clock.now() / 1000), body)),
      },
      body,
    });
    const signed = async (doc: unknown, key = secret) => {
      const text = JSON.stringify(doc);
      return new Response(text, {
        status: 200,
        headers: await standardWebhookHeaders(key, "r", Math.floor(tc.clock.now() / 1000), text),
      });
    };
    const pull = () => tc.app.services.inbox.pullHitlStatus(source.id, "apr_s");
    answers.push(() => new Response("{}", { status: 500 }));
    expect(await pull()).toBe(false);
    const forged = await signed(
      { type: "approval.status", data: { approval_id: "apr_s", status: "approved" } },
      "whsec_d3Jvbmc=",
    );
    answers.push(() => forged);
    expect(await pull()).toBe(false);
    const notJson = new Response("nope", {
      status: 200,
      headers: await standardWebhookHeaders(secret, "r", Math.floor(tc.clock.now() / 1000), "nope"),
    });
    answers.push(() => notJson);
    expect(await pull()).toBe(false);
    const other = await signed({ type: "approval.status", data: { approval_id: "apr_other", status: "approved" } });
    answers.push(() => other);
    expect(await pull()).toBe(false);
    expect(await pull()).toBe(false);
    const progress = await signed({
      type: "approval.status",
      data: {
        approval_id: "apr_s",
        status: "pending",
        requirements: [
          { approver: "a", quorum: 2, satisfied: false },
          { approver: "b", quorum: 1, satisfied: true },
        ],
      },
    });
    answers.push(() => progress);
    expect(await pull()).toBe(true);
    expect(tc.inbox.items()[0]).toMatchObject({ status: "pending", progress: { approvals: 1, required: 2 } });
    const denied = await signed({
      type: "approval.status",
      data: { approval_id: "apr_s", status: "denied", decided_by: null },
    });
    answers.push(() => denied);
    expect(await pull()).toBe(true);
    expect(tc.inbox.items()[0]?.status).toBe("denied");
    expect(tc.app.services.inbox.heldReviews(source.id, "apr_none")).toEqual([]);
    const pending = await tc.fetch(`/hooks/hitl/${source.id}/approvals/apr_none`, {
      headers: await standardWebhookHeaders(secret, "m2", Math.floor(tc.clock.now() / 1000), "GET approvals/apr_none"),
    });
    expect(pending.status).toBe(404);
    // The sweep runs every minute on the clock.
    await tc.advance(60_000);
  });
});

describe("API parameters and branches", () => {
  it("covers filters, control without request ids, and admin edges", async () => {
    await using tc = await createTestConsole();
    const { daemon } = await withDaemon(tc);
    const admin = await tc.as("ada", "admin");
    const s1 = await admin.sessions.start(daemon.daemon_id, {
      runner: "chat",
      cwd: testSessionCwd(),
      tenant: "acme",
      name: "first",
    });
    await until(
      async () => (await admin.sessions.get(daemon.daemon_id, s1.id)).session.status === "waiting_input" || undefined,
    );
    expect(
      (await admin.sessions.list({ status: "waiting_input", daemon_id: daemon.daemon_id, limit: 5 })).sessions,
    ).toHaveLength(1);
    expect((await admin.sessions.list({ before: s1.id })).sessions).toEqual([]);
    await admin
      .request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/resize`, { body: { cols: 80, rows: 24 } })
      .catch(() => {});
    await admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/interrupt`, { body: {} });
    await admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/input`, {
      body: { data_b64: "aGkK" },
    });
    await expect(
      admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/input`, { body: {} }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(
      admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/input`, {
        body: { text: "x", request_id: "r".repeat(200) },
      }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${s1.id}/stop`, {
      body: { grace_ms: 0 },
    });
    await expect(admin.sessions.get(daemon.daemon_id, "ses_missing")).rejects.toMatchObject({
      code: "console.not_found",
    });
    await expect(
      admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions`, { body: { idempotency_key: "k" } }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(
      admin.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions`, {
        body: { runner: "chat", cwd: testSessionCwd() },
      }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    expect(
      (await admin.sessions.events(daemon.daemon_id, s1.id, { after_seq: 0, limit: 2 })).events.length,
    ).toBeLessThanOrEqual(2);
    await expect(admin.request("GET", "/api/v1/sessions", { query: { limit: "nope" } })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.request("POST", "/api/v1/daemons/preview", { body: {} })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.request("POST", "/api/v1/tokens", { body: { name: "x" } })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.request("POST", "/api/v1/tokens", { body: "[1]" as never })).rejects.toBeDefined();
    const big = await tc.fetch("/api/v1/tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${(await tc.app.services.auth.createToken("big", ["admin", "read"], { createdBy: "t" })).token}`,
      },
      body: JSON.stringify({ name: "x".repeat(1_000_001) }),
    });
    expect(big.status).toBe(413);
    expect((await admin.daemons.update(daemon.daemon_id, { name: null })).name).toBe("in-process");
    expect(
      (await admin.receipts.list({ by: "console:ada", kind: "operator_action", limit: 5 })).length,
    ).toBeGreaterThan(0);
    expect(await admin.runs.list({ status: "completed", limit: 5 })).toEqual([]);
    await admin.users.set("x@example.com", "viewer");
    const viewer = await tc.as("x@example.com", "viewer");
    await viewer.request("POST", "/api/v1/logout");
    const token = await tc.token("t", ["read"]);
    await token.request("POST", "/api/v1/logout");
    const doctorHome = fs.mkdtempSync(path.join(os.homedir(), ".vpc-doc-"));
    made.push(doctorHome);
    const withFile = await createConsole({ home: doctorHome, env: {}, webRoot: false, identityVault: undefined });
    try {
      const t = (await withFile.services.auth.createToken("d", ["admin", "read"], { createdBy: "t" })).token;
      const doctor = await withFile.fetch(
        new Request("http://127.0.0.1:7071/api/v1/doctor", { headers: { authorization: `Bearer ${t}` } }),
      );
      const report = (await doctor.json()) as { warnings: string[]; identity_storage: string };
      if (report.identity_storage === "file") expect(report.warnings[0]).toContain("identity.json");
      // A --home the daemon does not hide (not the default, not $VIEWPORT_CONSOLE_HOME): doctor says how to fix it.
      expect(report.warnings.join(" ")).toContain(`export VIEWPORT_CONSOLE_HOME=${doctorHome}`);
      expect(report).toMatchObject({ home_coverage: "unprotected" });
      tc.app.services.registry.update(daemon.daemon_id, { child_isolation: "none" });
      const doc2 = await admin.doctor();
      expect((doc2.warnings as string[]).some((w) => w.includes("reports no child isolation"))).toBe(true);
    } finally {
      await withFile.close();
    }
    void memoryVault;
  });
});
