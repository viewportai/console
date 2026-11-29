import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callTool, createTestSupervisor, exit, fakeRunner, say, waitForInput } from "@viewportai/daemon/testing";
import { standardWebhookHeaders } from "@viewportai/hitl/crypto";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/main.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole, type TestConsole, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("inProcessDaemon: owner socket, faults and protocol edges", () => {
  it("serves the owner role: hello, peers, offers with targets, refusals", async () => {
    const supervisor = createTestSupervisor({ runners: [fakeRunner("chat", [say("hi"), exit(0)])] });
    const daemon = inProcessDaemon(supervisor, { relayUrl: "wss://relay.example", relayToken: "tok-0123456789abcdef" });
    const local = daemon.local();
    const hello = await local.hello();
    expect(hello.role).toBe("owner");
    const offer = await local.offer({
      role: "viewer",
      ttl_ms: 60_000,
      name: "n",
      relay_url: "wss://relay.example",
      direct_url: "ws://127.0.0.1:7070/v1/connect",
    });
    expect(offer.link).toContain("&t=");
    expect(daemon.peers()).toEqual([]);
    expect(daemon.channels).toBe(1);
    await local.close();
    await daemon.close();
    await daemon.close();
  });

  it("drops a channel on a malformed message and ignores unknown pushes", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [fakeRunner("chat", [waitForInput(), exit(0)])] }),
    );
    daemon.faults.inject(JSON.stringify({ type: "future.push", x: 1 }));
    daemon.faults.inject(
      JSON.stringify({
        type: "event",
        session_id: "ses_00000000000000000000000001",
        seq: 1,
        at: "2026-01-01T00:00:00.000Z",
        event: { type: "brand_new" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(tc.app.services.hub.isOnline(daemon.daemon_id)).toBe(true);
    daemon.faults.inject("{not json");
    await until(() => !tc.app.services.hub.isOnline(daemon.daemon_id) || undefined);
    expect(tc.app.services.hub.state(daemon.daemon_id)).toMatchObject({ status: "offline" });
  });

  it("refuses requests the role may not send, oversized messages, and unknown peers on revoke", async () => {
    await using tc = await createTestConsole();
    const supervisor = createTestSupervisor({ runners: [fakeRunner("chat", [waitForInput(), exit(0)])] });
    const daemon = await tc.pairDaemon(supervisor);
    const hub = tc.app.services.hub;
    await expect(hub.request(daemon.daemon_id, { type: "peers.list" } as never)).rejects.toMatchObject({
      details: { daemon: { code: "daemon.forbidden" } },
    });
    const session = await daemon.start("chat");
    await until(async () => (await supervisor.get(session.id))?.info.status === "waiting_input" || undefined);
    await expect(
      hub.request(daemon.daemon_id, { type: "session.input", session_id: session.id, text: "x".repeat(70_000) }),
    ).rejects.toBeDefined();
    await until(() => hub.isOnline(daemon.daemon_id) || undefined).catch(() => {});
    await tc.app.services.hub.reconnect(daemon.daemon_id);
    const local = daemon.local();
    await expect(local.offer({ role: "controller", ttl_ms: 30_000 })).resolves.toMatchObject({
      offer_id: expect.stringMatching(/^off_/),
    });
    await local.close();
    daemon.revoke("vpp_unknown");
    await expect(
      hub.request(daemon.daemon_id, { type: "approval.get", approval_id: "apr_0000000000000000000000ZZZZ", offset: 0 }),
    ).rejects.toMatchObject({
      details: { daemon: { code: "daemon.approval_not_found" } },
    });
  });
});

describe("inbox: HITL outcomes over the webhook path", () => {
  async function hitl(tc: TestConsole, approvalId: string, extra: Record<string, unknown> = {}) {
    const admin = await tc.as("ada", "admin");
    const added = await admin.sources.add({
      kind: "hitl",
      name: `gate-${approvalId}`,
      reply_url: "http://gate.test/hitl/console",
      protocol: "webhook",
    });
    const body = JSON.stringify({
      type: "approval.requested",
      data: {
        approval_id: approvalId,
        tool: "pay",
        args: { amount: 1 },
        args_digest: `sha256:${"a".repeat(64)}`,
        digest: `sha256:${"b".repeat(64)}`,
        approver: "finance",
        expires_at: "2026-01-01T00:10:00.000Z",
        edits: true,
        redacted: false,
        ...extra,
      },
    });
    const headers = await standardWebhookHeaders(
      added.webhook!.secret,
      `m_${approvalId}`,
      Math.floor(tc.clock.now() / 1000),
      body,
    );
    await tc.fetch(`/hooks/hitl/${added.source.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    return { admin, item: (await admin.inbox.list({ source_id: added.source.id }))[0]! };
  }

  it("handles accepted-not-decided, conflicts, refusals, 404s and retryable failures", async () => {
    const replies: (() => Response)[] = [];
    const gateHost = "http://gate.test";
    await using tc = await createTestConsole({
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== gateHost) throw new TypeError("no host");
        const next = replies.shift();
        if (!next) throw new TypeError("no reply scripted");
        return next();
      },
    });
    const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

    const quorum = await hitl(tc, "apr_q");
    replies.push(json(200, { status: "accepted", approval_status: "pending" }));
    const accepted = await quorum.item.approve({ editedArgs: { amount: 2 } });
    expect(accepted.outcome).toBe("accepted");
    expect(accepted.item.status).toBe("pending");
    await expect(tc.receipts).toHaveReceipt("approval_response", {
      edited_args_digest: expect.stringMatching(/^sha256:/),
    });

    const conflict = await hitl(tc, "apr_c");
    replies.push(json(200, { status: "conflict", approval_status: "denied", code: "hitl.already_decided" }));
    expect((await conflict.item.approve()).outcome).toBe("conflict");

    const missing = await hitl(tc, "apr_m");
    replies.push(json(404, { error: "not_found" }));
    const notFound = await missing.item.deny({ message: "no", reason: "r" });
    expect(notFound).toMatchObject({ outcome: "rejected", error: { code: "hitl.not_found" } });

    const identity = await hitl(tc, "apr_i");
    replies.push(json(200, { status: "rejected", approval_status: "pending", code: "hitl.identity_unavailable" }));
    expect(await identity.item.approve()).toMatchObject({
      outcome: "rejected",
      error: { code: "hitl.identity_unavailable", message: "The gate could not resolve your identity; try again." },
    });
    replies.push(json(200, { status: "accepted", approval_status: "approved" }));
    expect((await identity.item.approve()).outcome).toBe("decided");

    // An edit the gate refuses because it still carries a redaction marker: 422 with the code, final for that answer,
    // and the item stays pending, so a person can answer again without the edit.
    const marked = await hitl(tc, "apr_e");
    replies.push(
      json(422, {
        status: "rejected",
        approval_status: "pending",
        code: "hitl.edit_touches_redacted",
        message: "This edit still contains a redacted value; approve without editing, or deny",
      }),
    );
    expect(await marked.item.approve({ editedArgs: { amount: 3 } })).toMatchObject({
      outcome: "rejected",
      error: { code: "hitl.edit_touches_redacted", message: expect.stringMatching(/Approve without editing, or deny/) },
    });
    expect((await marked.admin.inbox.get(marked.item.key)).status).toBe("pending");
    replies.push(json(200, { status: "accepted", approval_status: "approved" }));
    expect((await marked.item.approve()).outcome).toBe("decided");

    const big = await hitl(tc, "apr_b");
    replies.push(json(413, { error: "too_large" }));
    expect(await big.item.approve()).toMatchObject({ outcome: "rejected", error: { code: "hitl.too_large" } });

    const flaky = await hitl(tc, "apr_f");
    replies.push(
      json(503, {}),
      () => new Response("not json", { status: 200 }),
      json(200, { status: "duplicate", approval_status: "approved" }),
    );
    expect((await flaky.item.approve()).outcome).toBe("sending");
    await tc.advance(2000);
    await tc.advance(5000);
    await until(async () => (await flaky.admin.inbox.get(flaky.item.key)).status === "approved" || undefined);

    const noReply = await (await tc.as("ada", "admin")).sources.add({
      kind: "hitl",
      name: "receive-only",
      protocol: "webhook",
    });
    const body = JSON.stringify({
      type: "approval.requested",
      data: {
        approval_id: "apr_r",
        tool: "x",
        args: {},
        args_digest: `sha256:${"a".repeat(64)}`,
        digest: `sha256:${"b".repeat(64)}`,
        approver: "a",
        expires_at: "2026-01-01T00:10:00.000Z",
      },
    });
    const headers = await standardWebhookHeaders(
      noReply.webhook!.secret,
      "m_r",
      Math.floor(tc.clock.now() / 1000),
      body,
    );
    await tc.fetch(`/hooks/hitl/${noReply.source.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    const blocked = (await (await tc.as("ada", "admin")).inbox.list({ source_id: noReply.source.id }))[0]!;
    expect(blocked).toMatchObject({ answerable: false, blocked: { code: "no_reply_channel" } });
    await expect(blocked.approve()).rejects.toMatchObject({ code: "console.not_answerable" });
    const ignored = JSON.stringify({ type: "approval.other", data: {} });
    const r = await tc.fetch(`/hooks/hitl/${noReply.source.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await standardWebhookHeaders(noReply.webhook!.secret, "m_o", Math.floor(tc.clock.now() / 1000), ignored)),
      },
      body: ignored,
    });
    expect(await r.json()).toMatchObject({ ignored: "approval.other" });
  });
});

describe("daemon answers with the actor enabled", () => {
  it("sends `actor` only to daemons where an admin enabled it", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [fakeRunner("gated", [callTool("Bash", {}, { approval: true }), exit(0)])] }),
    );
    const admin = await tc.as("ada", "admin");
    await admin.daemons.update(daemon.daemon_id, { send_actor: true });
    const session = await daemon.start("gated");
    await expect(tc.inbox).toHaveItem({ status: "pending" });
    const item = (await admin.inbox.first())!;
    expect((await item.approve()).outcome).toBe("decided");
    const events = [];
    for await (const event of session.events()) {
      events.push(event);
      if (event.type === "approval_resolved") break;
    }
    expect(events.at(-1)).toMatchObject({ type: "approval_resolved", actor: "console:ada" });
  });
});

describe("CLI output modes", () => {
  it("prints JSON for every listing and exits non-zero on a broken chain", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-json-"));
    made.push(home);
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }));
    await network.add(daemon);
    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const errors: string[] = [];
      const io: CliIO = {
        out: (l) => lines.push(l),
        err: (l) => errors.push(l),
        env: {},
        cwd: home,
        consoleOptions: { network, identityVault: memoryVault() },
      };
      const code = await runCli(["--home", home, ...args], io);
      return { code, lines, errors, json: () => JSON.parse(lines.join("\n")) as unknown };
    };
    expect((await run("pair", (await daemon.offer()).link, "--json")).json()).toMatchObject({
      daemon: { role: "controller" },
    });
    // Sources live outside Console's home: a root inside it is refused (it holds keys).
    const data = fs.mkdtempSync(path.join(os.homedir(), ".vpc-json-data-"));
    made.push(data);
    const runs = path.join(data, "runs");
    fs.mkdirSync(runs);
    expect((await run("sources", "add", "evals", runs, "--name", "suite", "--json")).json()).toMatchObject({
      source: { name: "suite" },
    });
    fs.writeFileSync(path.join(data, "r.jsonl"), "");
    expect((await run("sources", "add", "receipts", path.join(data, "r.jsonl"))).code).toBe(0);
    expect((await run("sources", "add", "hitl", "--name", "plain", "--webhook")).lines.join("\n")).toContain(
      "webhook secret",
    );
    expect(Array.isArray((await run("sources", "--json")).json())).toBe(true);
    expect(Array.isArray((await run("tokens", "--json")).json())).toBe(true);
    expect((await run("tokens", "add", "x", "--json")).json()).toMatchObject({
      token: expect.stringMatching(/^vct_x_/),
    });
    expect((await run("identity", "--json")).json()).toMatchObject({ storage: "memory" });
    expect((await run("doctor", "--json")).json()).toMatchObject({ auth_mode: "local" });
    expect((await run("receipts", "--json")).json()).toMatchObject({ ok: true });
    expect((await run("receipts", "anchor", "--json")).json()).toMatchObject({
      digest: expect.stringMatching(/^sha256:/),
    });
    expect(((await run("daemons", "--json")).json() as unknown[]).length).toBe(1);
    const id = ((await run("daemons", "--json")).json() as { daemon_id: string }[])[0]!.daemon_id;
    daemon.faults.offline(true);
    const removed = await run("daemons", "rm", id);
    expect(removed.lines[0]).toMatch(/viewport-daemon peers revoke vpp_/);
    fs.writeFileSync(path.join(home, "server.json"), JSON.stringify({ url: "http://127.0.0.1:1", pid: 999_999_999 }));
    expect((await run("down")).lines[0]).toContain("stale server.json");
    expect((await run("sources", "rm", "nope")).code).toBe(1);
    await daemon.close();
  });
});
