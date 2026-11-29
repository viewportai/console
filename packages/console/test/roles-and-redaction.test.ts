import { describe, expect, it } from "vitest";
import { createTestConsole, TEST_CONSOLE_URL, testSessionCwd } from "../src/testing/index.js";

describe("roles never grant scopes the caller lacks", () => {
  it("an approve-less admin token cannot make anyone a controller or admin (header proxy mode)", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "dana@example.com": "viewer" },
      },
    });
    const { token } = await tc.app.services.auth.createToken("ops", ["read", "control", "admin"], { createdBy: "t" });
    const put = (role: string) =>
      tc.app.fetch(
        new Request(`${TEST_CONSOLE_URL}/api/v1/users/eve@example.com`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ role }),
        }),
      );
    for (const role of ["controller", "admin"]) {
      const res = await put(role);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { details: { scopes: string[] } }).details.scopes).toContain("approve");
    }
    expect((await put("viewer")).status).toBe(200);
    const me = await tc.app.fetch(
      new Request(`${TEST_CONSOLE_URL}/api/v1/me`, {
        headers: { "x-viewport-proxy-secret": "s".repeat(32), "x-forwarded-email": "eve@example.com" },
      }),
      { remoteAddress: "10.1.2.3" },
    );
    expect(((await me.json()) as { scopes: string[] }).scopes).not.toContain("approve");
    // A full admin still assigns any role.
    const ada = await tc.token("ada", ["read", "control", "approve", "admin"]);
    expect(
      (
        await ada.request<{ user: { role: string } }>("PUT", "/api/v1/users/eve@example.com", {
          body: { role: "controller" },
        })
      ).user.role,
    ).toBe("controller");
  });
});

describe("approval args in SessionInfo go through the redactor", () => {
  it("never shows a viewer a secret that the matching events redact: sessions, inbox, trajectory", async () => {
    const { callTool, createTestSupervisor, exit, fakeRunner } = await import("@viewportai/daemon/testing");
    const { until } = await import("../src/testing/index.js");
    await using tc = await createTestConsole();
    const secret = "Bearer abcdefghijklmnopqrstuvwxyz0123456789";
    const supervisor = createTestSupervisor({
      runners: [
        fakeRunner("agent", [
          // A whole credential value is masked; the command around it never is (masking cannot hide what runs).
          callTool("Bash", { command: 'curl -H "Authorization: $AUTH" x', authorization: secret }, { approval: true }),
          exit(0),
        ]),
      ],
      clock: tc.clock,
    });
    const daemon = await tc.pairDaemon(supervisor);
    const session = await daemon.start("agent");
    const viewer = await tc.as("vic", "viewer");
    const listed = await until(async () => {
      const s = (await viewer.sessions.list()).sessions.find((x) => x.id === session.id);
      return s && s.pending_approvals.length > 0 ? s : undefined;
    });
    const text = JSON.stringify(listed);
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(text).toContain("[redacted hmac:");
    expect(text).toContain('curl -H \\"Authorization: $AUTH\\" x');
    expect(JSON.stringify(await viewer.sessions.get(daemon.daemon_id, session.id))).not.toContain("abcdefghijklmnop");
    const item = await until(() => tc.inbox.items()[0]);
    expect(JSON.stringify(item.action)).not.toContain("abcdefghijklmnop");
    expect(item).toMatchObject({ redacted: true, can_edit: false });
    expect(JSON.stringify(await viewer.sessions.trajectory(daemon.daemon_id, session.id))).not.toContain(
      "abcdefghijklmnop",
    );
    // The digest is still the daemon's over the real action: an approver's answer binds and lands.
    // The masked value is listed by path, and approving without seeing it needs an explicit acknowledgement.
    expect(item).toMatchObject({ hidden: { count: 1, paths: ["authorization"] }, hidden_by: "console" });
    const cam = await tc.as("cam", "controller");
    await expect(cam.inbox.answer(item.key, { answer: "approve", digest: item.digest })).rejects.toMatchObject({
      code: "console.not_answerable",
      status: 409,
      details: {
        blocked: "hidden_unacknowledged",
        hidden: { count: 1, paths: ["authorization"] },
        hidden_by: "console",
      },
    });
    const answered = await cam.inbox.answer(item.key, {
      answer: "approve",
      digest: item.digest,
      acknowledge_hidden: true,
    });
    expect(answered.outcome).toBe("decided");
  });
});

describe("an ambiguous re-pair is verified with the link's targets", () => {
  it("adopts the new pairing when the daemon answers there, and keeps the old record when it does not", async () => {
    const { createTestSupervisor } = await import("@viewportai/daemon/testing");
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [] }));
    const id = daemon.daemon_id;
    const { registry, hub } = tc.app.services;
    // The daemon commits the re-pair, then the channel drops before its answer arrives.
    const ambiguous = async (name: string, offline: boolean) => {
      const offer = await daemon.offer({ name });
      daemon.faults.pause();
      const pairing = tc.app.daemons.pair(offer.link, { replace: true }).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 20));
      if (offline) daemon.faults.offline(true);
      daemon.faults.drop();
      daemon.faults.resume();
      return pairing;
    };
    const adopted = (await ambiguous("renamed", false)) as { daemon: { name: string } };
    expect(adopted.daemon.name).toBe("renamed");
    expect(registry.get(id)?.name).toBe("renamed");
    expect(hub.isOnline(id)).toBe(true);
    const failed = await ambiguous("never", true);
    expect(failed).toMatchObject({ code: "console.pair_unreachable" });
    expect(registry.get(id)?.name).toBe("renamed");
    expect(registry.pending()).toEqual([]);
    daemon.faults.offline(false);
  });
});

describe("source config, request ids, sign-in limits and proxy users", () => {
  it("a tenant-scoped admin sees no source config", async () => {
    await using tc = await createTestConsole();
    const ada = await tc.token("ada", ["read", "control", "approve", "admin"]);
    await ada.sources.add({ kind: "hitl", name: "refunds", reply_url: "http://gate.test/hitl/console" });
    const scoped = await tc.token("acme-admin", ["read", "admin"], { tenants: ["acme"] });
    const seen = (await scoped.sources.list("hitl"))[0]!;
    expect(seen.config).toEqual({});
    expect((await ada.sources.list("hitl"))[0]!.config).not.toEqual({});
  });

  it("any failure after sending leaves the request id unknown, never free for a blind retry", async () => {
    const { createTestSupervisor, exit, fakeRunner, waitForInput } = await import("@viewportai/daemon/testing");
    const { until } = await import("../src/testing/index.js");
    const { ConsoleError } = await import("../src/errors.js");
    await using tc = await createTestConsole();
    const runner = fakeRunner("chat", [waitForInput(), waitForInput(), exit(0)]);
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [runner], clock: tc.clock }));
    const cam = await tc.as("cam", "controller");
    const session = await cam.sessions.start(daemon.daemon_id, { runner: "chat", cwd: testSessionCwd() });
    await until(
      async () =>
        (await cam.sessions.get(daemon.daemon_id, session.id)).session.status === "waiting_input" || undefined,
    );
    const hub = tc.app.services.hub;
    const original = hub.request.bind(hub);
    // The daemon takes the input, then Console fails internally before recording the result.
    hub.request = (async (...args: Parameters<typeof original>) => {
      await original(...args);
      throw new ConsoleError("console.internal", "boom");
    }) as typeof hub.request;
    await expect(cam.sessions.input(daemon.daemon_id, session.id, { text: "once" }, "r1")).rejects.toMatchObject({
      code: "console.internal",
    });
    hub.request = original;
    await expect(cam.sessions.input(daemon.daemon_id, session.id, { text: "once" }, "r1")).rejects.toMatchObject({
      code: "console.conflict",
      details: { state: "unknown" },
    });
    expect(runner.runs[0]!.inputs).toEqual(["once"]);
    // A request refused before sending (bad input) frees the id.
    await expect(
      cam.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions/${session.id}/input`, {
        body: { request_id: "r2" },
      }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
    await cam.sessions.input(daemon.daemon_id, session.id, { text: "two" }, "r2");
    expect(runner.runs[0]!.inputs).toEqual(["once", "two"]);
  });

  it("failures from one peer never lock out a valid sign-in link", async () => {
    await using tc = await createTestConsole({ publicUrl: undefined, port: 7071 });
    const origin = { origin: "http://127.0.0.1:7071", host: "127.0.0.1:7071", "content-type": "application/json" };
    const login = (token: string) =>
      tc.app.fetch(
        new Request("http://127.0.0.1:7071/api/v1/login", {
          method: "POST",
          headers: origin,
          body: JSON.stringify({ token }),
        }),
        { remoteAddress: "127.0.0.1" },
      );
    for (let i = 0; i < 10; i++) expect((await login(`guess${i}`)).status).toBe(401);
    expect((await login("guess")).status).toBe(429);
    const link = await tc.app.signInLink();
    expect((await login(new URL(link).hash.slice("#t=".length))).status).toBe(201);
  });

  it("a live proxy user removed from the users list falls back to the default role, not what it had", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          default_role: "viewer",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "dana@example.com": "admin" },
      },
    });
    const auth = tc.app.services.auth;
    const before = await auth.refresh({
      kind: "user",
      id: "dana@example.com",
      by: "console:dana@example.com",
      scopes: new Set(["read", "control", "approve", "admin"]),
      tenants: null,
    });
    expect(before?.scopes.has("admin")).toBe(true);
    auth.removeUser("dana@example.com");
    const after = await auth.refresh({
      kind: "user",
      id: "dana@example.com",
      by: "console:dana@example.com",
      scopes: new Set(["read", "control", "approve", "admin"]),
      tenants: null,
    });
    expect([...(after?.scopes ?? [])]).toEqual(["read"]);
  });
});
