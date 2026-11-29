import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit } from "@viewportai/core";
import { durableTrace, jsonl } from "@viewportai/core/store";
import { callTool, createTestSupervisor, exit, fakeRunner } from "@viewportai/daemon/testing";
import { ReceiptLog } from "@viewportai/hitl";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ConsoleClient } from "../src/client/index.js";
import { createTestConsole, testSessionCwd, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * DESIGN 16 tenancy: a tenant-scoped user never sees another tenant's sessions, approvals, runs, eval runs or
 * receipts through any route, filter or live topic. One table over every read endpoint.
 */
describe("tenant isolation over every endpoint", () => {
  it("an acme-scoped principal sees only acme records, whatever the parameters", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({
        runners: [fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
      }),
    );
    const acmeSession = await daemon.start("gated", { tenant: "acme" });
    const globexSession = await daemon.start("gated", { tenant: "globex" });
    const nullSession = await daemon.start("gated", {});
    await until(() => tc.inbox.items().length === 3 || undefined);

    const dir = fs.mkdtempSync(path.join(os.homedir(), ".viewport-console-ten-"));
    made.push(dir);
    const store = jsonl(path.join(dir, "trajectories"));
    for (const [trajectoryId, tenant] of [
      ["trj_acme", "acme"],
      ["trj_globex", "globex"],
    ] as const)
      await durableTrace(async () => emit({ type: "message", role: "user", content: "hi" } as never), {
        store,
        trajectoryId,
        tenant,
        episodeId: "ep_1",
      });
    const evalsDir = path.join(dir, "runs");
    fs.mkdirSync(evalsDir);
    fs.writeFileSync(path.join(evalsDir, "index.json"), "{}");
    const receiptsFile = path.join(dir, "receipts.jsonl");
    const log = new ReceiptLog((await import("@viewportai/hitl")).fileReceipts(receiptsFile));
    await log.append({ kind: "checkpoint", by: "ops" });
    await log.append({ kind: "approval_decided", tenant: "acme", approval_id: "apr_a", by: "x" });
    await log.append({ kind: "approval_decided", tenant: "globex", approval_id: "apr_g", by: "x" });

    const admin = await tc.as("ada", "admin");
    const trajectories = await admin.sources.add({ kind: "trajectories", dir: path.join(dir, "trajectories") });
    const evals = await admin.sources.add({ kind: "evals", dir: evalsDir });
    const receipts = await admin.sources.add({ kind: "receipts", path: receiptsFile });
    await tc.app.services.chain.append("acme-op", {
      kind: "operator_action",
      action: "x",
      by: "console:ada",
      tenant: "acme",
    });
    await tc.app.services.chain.append("globex-op", {
      kind: "operator_action",
      action: "x",
      by: "console:ada",
      tenant: "globex",
    });

    const acme = await tc.as("acme-ops", "controller", { tenants: ["acme"] });
    const acmeToken = await tc.token("acme-bot", ["read", "approve"], { tenants: ["acme"] });
    const dId = daemon.daemon_id;
    const itemOf = (sessionId: string) => tc.inbox.items().find((i) => i.session?.session_id === sessionId)!;

    for (const client of [acme, acmeToken]) {
      const sessions = (await client.sessions.list()).sessions.map((s) => s.id);
      expect(sessions).toEqual([acmeSession.id]);
      for (const tenant of ["globex", "acme"]) {
        const filtered = (await client.sessions.list({ tenant })).sessions.map((s) => s.id);
        expect(filtered).toEqual(tenant === "acme" ? [acmeSession.id] : []);
      }
      for (const other of [globexSession.id, nullSession.id]) {
        for (const call of [
          () => client.sessions.get(dId, other),
          () => client.sessions.events(dId, other),
          () => client.sessions.trajectory(dId, other),
          () => client.inbox.get(itemOf(other).key),
          () => client.inbox.answer(itemOf(other).key, { answer: "approve", digest: itemOf(other).digest }),
        ])
          await expect(call()).rejects.toMatchObject({ code: "console.not_found" });
      }
      expect((await client.inbox.list()).map((i) => i.session?.session_id)).toEqual([acmeSession.id]);
      expect((await client.inbox.list({ tenant: "globex" })).length).toBe(0);
      expect((await client.runs.list()).map((r) => r.trajectory_id)).toEqual(["trj_acme"]);
      expect((await client.runs.list({ tenant: "globex" })).length).toBe(0);
      await expect(client.runs.get(trajectories.source.id, "trj_globex")).rejects.toMatchObject({
        code: "console.not_found",
      });
      expect((await client.sources.file(evals.source.id, "index.json")).status).toBe(404);
      expect((await client.sources.receipts(receipts.source.id)).map((r) => r.tenant)).toEqual(["acme"]);
      expect((await client.sources.receipts(receipts.source.id, { tenant: "globex" })).length).toBe(0);
      expect((await client.receipts.list()).every((r) => r.tenant === "acme")).toBe(true);
      expect((await client.sources.verify("console")).chains.map((c) => c.chain)).toEqual(["acme"]);
    }
    await expect(acme.sessions.start(dId, { runner: "gated", cwd: testSessionCwd() })).rejects.toMatchObject({
      code: "console.forbidden",
    });
    await expect(
      acme.sessions.start(dId, { runner: "gated", cwd: testSessionCwd(), tenant: "globex" }),
    ).rejects.toMatchObject({
      code: "console.forbidden",
    });
    expect((await acme.sessions.start(dId, { runner: "gated", cwd: testSessionCwd(), tenant: "acme" })).tenant).toBe(
      "acme",
    );

    // Live topics: the inbox topic and session topics are scoped the same way.
    const listening = await tc.app.listen({ host: "127.0.0.1", port: 0 });
    const real = new ConsoleClient({
      url: listening.url,
      token: (await tc.app.services.auth.createToken("acme-live", ["read"], { tenants: ["acme"], createdBy: "t" }))
        .token,
      WebSocket: WebSocket as never,
    });
    const live = await real.live();
    const inboxSub = await live.subscribe({ topic: "inbox" });
    const first = await inboxSub[Symbol.asyncIterator]().next();
    const items = (first.value as { data: { items: { tenant: string }[] } }).data.items;
    expect(items.map((i) => i.tenant)).toEqual(["acme", "acme"].slice(0, items.length));
    expect(items.every((i) => i.tenant === "acme")).toBe(true);
    const denied = await live.subscribe({ topic: "session", daemon_id: dId, session_id: globexSession.id });
    const answer = await denied[Symbol.asyncIterator]().next();
    expect(answer.value).toMatchObject({ type: "result", ok: false, error: { code: "console.not_found" } });
    live.close();
  });
});

describe("the live gateway (DESIGN 5.2)", () => {
  it("authenticates by single-use ticket, checks Origin, streams a session and the inbox", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({
        runners: [fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
      }),
    );
    const listening = await tc.app.listen({ host: "127.0.0.1", port: 0 });
    const token = (await tc.app.services.auth.createToken("live", ["read", "approve", "control"], { createdBy: "t" }))
      .token;
    const client = new ConsoleClient({ url: listening.url, token, WebSocket: WebSocket as never });
    const { ticket } = await client.request<{ ticket: string }>("POST", "/api/v1/live/ticket");
    const wsUrl = `${listening.url.replace("http", "ws")}/api/v1/live?ticket=${ticket}`;
    const refused = (url: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(url, { headers });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.on("open", () => {
          ws.close();
          resolve(101);
        });
      });
    expect(await refused(wsUrl, { origin: "http://evil.example" })).toBe(403);
    expect(await refused(wsUrl)).toBe(101);
    expect(await refused(wsUrl)).toBe(401); // single use
    expect(await refused(`${listening.url.replace("http", "ws")}/api/v1/other`)).toBe(404);

    const watched: string[] = [];
    const watching = (async () => {
      for await (const item of client.inbox.watch()) {
        watched.push(item.action.tool_name);
        return item;
      }
    })();
    const session = await daemon.start("gated");
    const item = await watching;
    expect(watched).toEqual(["Bash"]);
    const live = await client.live();
    const sub = await live.subscribe({
      topic: "session",
      daemon_id: daemon.daemon_id,
      session_id: session.id,
      after_seq: 0,
    });
    const daemonsSub = await live.subscribe({ topic: "daemons" });
    await item!.approve();
    const seen: string[] = [];
    for await (const message of sub) {
      if (message.type === "event") seen.push(message.event.type);
      if (seen.includes("exit")) break;
    }
    expect(seen).toContain("approval_resolved");
    const first = await daemonsSub[Symbol.asyncIterator]().next();
    expect((first.value as { data: { daemons: unknown[] } }).data.daemons).toHaveLength(1);
    sub.close();
    live.close();
  });
});
