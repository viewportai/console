import { callTool, createTestSupervisor, exit, fakeRunner, output, say } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { burstRunner, createTestConsole, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const gated = (name = "gated", args: Record<string, unknown> = { command: "ls" }) =>
  fakeRunner(name, [callTool("Bash", args, { approval: true }), say("after"), exit(0)]);

describe("inbox: daemon approvals end to end", () => {
  it("loads a truncated action with approval.get, verifies it, then answers", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [gated("big", { content: "x".repeat(20_000) })] }),
    );
    await daemon.start("big");
    await expect(tc.inbox).toHaveItem({ args_fetched: true, answerable: true });
    const item = tc.inbox.items()[0]!;
    expect((item.action.args as { content: string }).content).toHaveLength(20_000);
    const cam = await tc.as("cam", "controller");
    expect((await (await cam.inbox.get(item.key)).approve()).outcome).toBe("decided");
  });

  it("refuses an answer to a truncated action while its full args are still loading (the digest binds, it does not show)", async () => {
    await using tc = await createTestConsole();
    // approval.get does not come back: the full action is never fetched or verified.
    const hub = tc.app.services.hub as unknown as { approvalAction: (...a: unknown[]) => Promise<unknown> };
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const original = hub.approvalAction.bind(hub);
    hub.approvalAction = async (...args: unknown[]) => {
      await held;
      return original(...args);
    };
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [gated("big", { content: "x".repeat(20_000) })] }),
    );
    await daemon.start("big");
    await expect(tc.inbox).toHaveItem({ answerable: false });
    const item = tc.inbox.items()[0]!;
    // The session's SessionInfo blanked the args (2 KiB or more): nothing partial is shown or answerable.
    expect(item.action.args).toEqual({});
    expect(item.args_fetched).toBeUndefined();
    expect(item.blocked).toMatchObject({ code: "loading" });
    const cam = await tc.as("cam", "controller");
    await expect(cam.inbox.answer(item.key, { answer: "approve", digest: item.digest })).rejects.toMatchObject({
      code: "console.not_answerable",
      status: 409,
      details: { blocked: "loading" },
    });
    // Once approval.get returns and verifies against the digest, the full args show and it can be answered.
    release();
    await expect(tc.inbox).toHaveItem({ args_fetched: true, answerable: true });
    expect(((await cam.inbox.get(item.key)).action.args as { content: string }).content).toHaveLength(20_000);
    expect((await (await cam.inbox.get(item.key)).approve()).outcome).toBe("decided");
  });

  it("shows every approval of a session with more than 8 open", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [burstRunner("burst", 10)] }));
    await daemon.start("burst");
    await until(() => tc.inbox.items().length === 10 || undefined);
    expect(new Set(tc.inbox.items().map((i) => i.approval_id)).size).toBe(10);
  });

  it("learns outcomes decided elsewhere: by timeout, by another answerer, by the session ending", async () => {
    await using tc = await createTestConsole();
    const supervisor = createTestSupervisor({
      runners: [gated(), gated("other")],
      approvalTimeoutMs: 60_000,
      clock: tc.clock,
    });
    const daemon = await tc.pairDaemon(supervisor);
    const timedOut = await daemon.start("gated");
    await until(() => tc.inbox.items().find((i) => i.session?.session_id === timedOut.id));
    await tc.advance(60_000);
    await until(() => tc.inbox.items().find((i) => i.session?.session_id === timedOut.id && i.status === "expired"));
    const elsewhere = await daemon.start("other");
    const pending = await until(() => tc.inbox.items().find((i) => i.session?.session_id === elsewhere.id));
    await supervisor.respond(pending.approval_id, { decision: "deny", resolvedBy: "local", actor: "someone" });
    const decided = await until(() =>
      tc.inbox.items().find((i) => i.session?.session_id === elsewhere.id && i.status === "denied"),
    );
    expect(decided.decision).toMatchObject({ answer: "deny", by: "local", actor: "someone" });
    const stopped = await daemon.start("gated");
    await until(() => tc.inbox.items().find((i) => i.session?.session_id === stopped.id));
    await stopped.stop();
    await until(() => tc.inbox.items().find((i) => i.session?.session_id === stopped.id && i.status === "cancelled"));
    // Someone else won: answering now is refused with who won.
    const cam = await tc.as("cam", "controller");
    await expect(cam.inbox.answer(decided.key, { answer: "approve", digest: decided.digest })).rejects.toMatchObject({
      code: "console.not_answerable",
      details: { status: "denied" },
    });
    tc.app.services.inbox.expireDue();
    expect(tc.app.services.inbox.prune("2030-01-01T00:00:00.000Z")).toBeGreaterThan(0);
  });

  it("records a conflict when another peer answers between load and send", async () => {
    await using tc = await createTestConsole();
    const supervisor = createTestSupervisor({ runners: [gated()] });
    const daemon = await tc.pairDaemon(supervisor);
    await daemon.start("gated");
    const item = await until(() => tc.inbox.items()[0]);
    const cam = await tc.as("cam", "controller");
    // The daemon's pushes are held, so Console still shows the item pending when another answer wins.
    daemon.faults.pause();
    await supervisor.respond(item.approval_id, { decision: "deny", resolvedBy: "local" });
    const answering = cam.inbox.answer(item.key, { answer: "approve", digest: item.digest, reason: "ok" });
    await new Promise((r) => setTimeout(r, 10));
    daemon.faults.resume();
    const result = await answering;
    expect(result.outcome).toBe("conflict");
    expect(result.item.status).toBe("denied");
    await expect(tc.receipts).toHaveReceipt("approval_decided", { code: "daemon.approval_already_resolved" });
  });

  it("refuses edits on deny, reasons that are too long, and unknown answers", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [gated()] }));
    await daemon.start("gated");
    const item = await until(() => tc.inbox.items()[0]);
    const cam = await tc.as("cam", "controller");
    await expect(
      cam.inbox.answer(item.key, { answer: "deny", digest: item.digest, edited_args: { command: "pwd" } }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(
      cam.inbox.answer(item.key, { answer: "approve", digest: item.digest, reason: "x".repeat(2001) }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(cam.inbox.answer(item.key, { answer: "maybe" as never, digest: item.digest })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(cam.inbox.get("d.nope.nope")).rejects.toMatchObject({ code: "console.not_found" });
    await expect(
      cam.request("POST", `/api/v1/inbox/${item.key}/answer`, { body: { answer: "approve" } }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    const counts = await cam.request<{ counts: Record<string, number> }>("GET", "/api/v1/inbox", {
      query: { status: "pending", source_id: daemon.daemon_id },
    });
    expect(counts.counts[daemon.daemon_id]).toBe(1);
  });
});

describe("admin routes", () => {
  it("daemons, tokens, users, identity, doctor and sign-in links", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [fakeRunner("chat", [output("hi\n"), exit(0)])] }),
    );
    const admin = await tc.as("ada", "admin");
    expect((await admin.daemons.get(daemon.daemon_id)).connection.status).toBe("online");
    const renamed = await admin.daemons.update(daemon.daemon_id, { name: "build-box", send_actor: true });
    expect(renamed).toMatchObject({ name: "build-box", name_from_daemon: "in-process", send_actor: true });
    await expect(admin.daemons.update(daemon.daemon_id, { name: "x".repeat(200) })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.daemons.get("vpd_missing")).rejects.toMatchObject({ code: "console.not_found" });
    const preview = await admin.daemons.preview((await daemon.offer()).link);
    expect(preview.daemon_id).toBe(daemon.daemon_id);
    await expect(admin.daemons.preview("garbage")).rejects.toMatchObject({ code: "console.pair_link_invalid" });
    await expect(admin.request("POST", "/api/v1/daemons", { body: {} })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    const created = await admin.tokens.create("ci", ["read"], ["acme"]);
    expect(created.token).toMatch(/^vct_ci_/);
    await expect(admin.tokens.create("ci", ["read"])).rejects.toMatchObject({ code: "console.conflict" });
    await expect(admin.tokens.create("Bad Name", ["read"])).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(admin.tokens.create("x", ["root" as never])).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    expect((await admin.tokens.list()).map((t) => t.name)).toContain("ci");
    await admin.tokens.revoke("ci");
    await expect(admin.tokens.revoke("ci")).rejects.toMatchObject({ code: "console.not_found" });
    await admin.users.set("dana@example.com", "controller", ["acme"]);
    expect((await admin.users.list()).find((u) => u.id === "dana@example.com")).toMatchObject({
      role: "controller",
      tenants: ["acme"],
    });
    await expect(admin.users.set("local", "viewer")).rejects.toMatchObject({ code: "console.forbidden" });
    await expect(admin.users.set("x", "root" as never)).rejects.toMatchObject({ code: "console.invalid_request" });
    const scoped = await tc.as("scoped-admin", "admin", { tenants: ["acme"] });
    await expect(scoped.tokens.create("other", ["read"], ["globex"])).rejects.toMatchObject({
      code: "console.forbidden",
    });
    expect((await admin.identity()).fingerprint).toMatch(/^vpp_/);
    expect((await admin.doctor()).secrets_encrypted).toBe(false);
    expect(await admin.signInLink()).toMatch(/\/login#t=/);
    const me = await admin.me();
    expect(me.console.fingerprint).toHaveLength(7);
    await expect(admin.request("POST", "/api/v1/login", { body: { token: "x" } })).rejects.toMatchObject({
      code: "console.origin_mismatch",
    });
    const removed = await admin.daemons.remove(daemon.daemon_id);
    expect(removed.left).toBe(true);
    await expect(tc.receipts).toHaveReceipt("operator_action", { action: "unpair" });
  });

  it("reads uncached output through the daemon and reports offline daemons", async () => {
    await using tc = await createTestConsole({ cache: { output: false } });
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [fakeRunner("chat", [output("one\n"), output("two\n"), exit(0)])] }),
    );
    const session = await daemon.start("chat");
    await session.result();
    const admin = await tc.as("ada", "admin");
    await until(async () => (await admin.sessions.list()).sessions[0]?.status === "exited" || undefined);
    const page = await admin.sessions.events(daemon.daemon_id, session.id);
    expect(page.events.filter((e) => e.event.type === "output")).toHaveLength(2);
    daemon.faults.offline(true);
    await until(() => !tc.app.services.hub.isOnline(daemon.daemon_id) || undefined);
    const cached = await admin.sessions.events(daemon.daemon_id, session.id);
    expect(cached.events.some((e) => e.event.type === "output")).toBe(false);
    await expect(admin.sessions.stop(daemon.daemon_id, session.id)).rejects.toMatchObject({
      code: "console.daemon_offline",
    });
    daemon.faults.offline(false);
    await tc.app.services.hub.reconnect(daemon.daemon_id);
    expect(tc.app.services.hub.isOnline(daemon.daemon_id)).toBe(true);
  });
});
