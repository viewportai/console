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
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import type { ConsoleApiError } from "../src/client/index.js";
import { createTestConsole, TEST_CONSOLE_URL, testSessionCwd, until } from "../src/testing/index.js";
import "../src/testing/vitest.js";

const runners = () => [
  fakeRunner("agent", [say("checking"), callTool("Bash", { command: "ls" }, { approval: true }), say("done"), exit(0)]),
  fakeRunner("chat", [say("hello"), waitForInput(), output("line\n"), say("bye"), exit(0)]),
];

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

describe("local sign-in and request checks (DESIGN 3.5, 11)", () => {
  it("exchanges a single-use sign-in token for a bearer session", async () => {
    await using tc = await createTestConsole({ publicUrl: undefined, port: 7071 });
    const link = await tc.app.signInLink();
    const token = new URL(link).hash.slice("#t=".length);
    const origin = { origin: "http://127.0.0.1:7071", host: "127.0.0.1:7071" };
    const req = (init: RequestInit) => tc.app.fetch(new Request("http://127.0.0.1:7071/api/v1/login", init));
    // No Origin: refused (a cross-site form or a script cannot sign in).
    expect((await req(json({ token }, { host: origin.host }))).status).toBe(403);
    const ok = await req(json({ token }, origin));
    expect(ok.status).toBe(201);
    const { session } = (await ok.json()) as { session: string };
    expect(session).toMatch(/^vcs_/);
    expect((await req(json({ token }, origin))).status).toBe(401);
    // Guessing is rate-limited per peer: 10 failed attempts a minute (the reuse above was one), then 429.
    for (let i = 0; i < 9; i++) expect((await req(json({ token: `guess${i}` }, origin))).status).toBe(401);
    expect((await req(json({ token: "guess" }, origin))).status).toBe(429);
    tc.clock.advance(61_000);
    expect((await req(json({ token: "guess" }, origin))).status).toBe(401);
    const me = await tc.app.fetch(
      new Request("http://127.0.0.1:7071/api/v1/me", {
        headers: { authorization: `Bearer ${session}`, host: origin.host },
      }),
    );
    expect(((await me.json()) as { role: string }).role).toBe("admin");
    // DNS rebinding: a foreign Host is refused even with a valid token.
    const rebound = await tc.app.fetch(
      new Request("http://evil.example/api/v1/me", { headers: { authorization: `Bearer ${session}` } }),
    );
    expect(rebound.status).toBe(421);
    // A foreign Origin is refused even with a valid token; so is a cross-site fetch.
    for (const headers of [{ origin: "http://127.0.0.1:3000" }, { "sec-fetch-site": "cross-site" }] as Record<
      string,
      string
    >[]) {
      const r = await tc.app.fetch(
        new Request("http://127.0.0.1:7071/api/v1/me", {
          headers: { authorization: `Bearer ${session}`, host: origin.host, ...headers },
        }),
      );
      expect(r.status).toBe(403);
    }
    const logout = await tc.app.fetch(
      new Request("http://127.0.0.1:7071/api/v1/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${session}`, host: origin.host },
      }),
    );
    expect(logout.status).toBe(200);
    const after = await tc.app.fetch(
      new Request("http://127.0.0.1:7071/api/v1/me", {
        headers: { authorization: `Bearer ${session}`, host: origin.host },
      }),
    );
    expect(after.status).toBe(401);
  });

  it("sends strict security headers and JSON-only bodies", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.token("adm", ["admin", "read"]);
    const health = await tc.fetch("/health");
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("referrer-policy")).toBe("no-referrer");
    const form = await tc.fetch("/api/v1/tokens", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Bearer ${await mint(tc)}` },
      body: "name=x&scopes=read",
    });
    expect(form.status).toBe(415);
    expect((await admin.me()).scopes).toContain("admin");
    expect((await tc.fetch("/api/v1/nope", { headers: { authorization: `Bearer ${await mint(tc)}` } })).status).toBe(
      404,
    );
    expect((await tc.fetch("/api/v1/me")).status).toBe(401);
    expect((await tc.fetch("/api/v1/me", { headers: { authorization: "Basic abc" } })).status).toBe(401);
    const web = await tc.fetch("/inbox");
    expect(web.status).toBe(404);
  });
});

let minted = 0;
async function mint(tc: Awaited<ReturnType<typeof createTestConsole>>): Promise<string> {
  return (await tc.app.services.auth.createToken(`t${++minted}`, ["read", "admin"], { createdBy: "test" })).token;
}

describe("proxy modes require proof (DESIGN 3.5, 11 row 8)", () => {
  it("header mode: secret plus trusted proxy address plus identity header", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "dana@example.com": "controller" },
      },
    });
    const call = (headers: Record<string, string>, remoteAddress: string) =>
      tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers }), { remoteAddress });
    const good = { "x-viewport-proxy-secret": "s".repeat(32), "x-forwarded-email": "dana@example.com" };
    expect((await call(good, "10.1.2.3")).status).toBe(200);
    expect((await call(good, "::ffff:10.1.2.3")).status).toBe(200);
    expect((await call(good, "192.168.1.5")).status).toBe(401);
    expect((await call({ "x-forwarded-email": "dana@example.com" }, "10.1.2.3")).status).toBe(401);
    expect((await call({ ...good, "x-viewport-proxy-secret": "wrong" }, "10.1.2.3")).status).toBe(401);
    expect((await call({ ...good, "x-forwarded-email": "eve@example.com" }, "10.1.2.3")).status).toBe(403);
  });

  it("tailscale mode: identity from whois of the connecting address only", async () => {
    await using tc = await createTestConsole({
      auth: "tailscale",
      tailscale: { whois: async (address) => (address === "100.64.0.7" ? { login: "sam@example.com" } : undefined) },
      config: { users: { "sam@example.com": "admin" } },
    });
    const call = (remoteAddress: string, headers: Record<string, string> = {}) =>
      tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers }), { remoteAddress });
    expect((await call("100.64.0.7")).status).toBe(200);
    expect((await call("100.64.0.8", { "tailscale-user-login": "sam@example.com" })).status).toBe(401);
  });

  it("cloudflare-access mode: a valid JWT for this team and audience", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    await using tc = await createTestConsole({
      auth: "cloudflare-access",
      cloudflareKeys: createLocalJWKSet({ keys: [jwk] }),
      config: {
        auth: { mode: "cloudflare-access", cloudflare_access: { team: "acme", audience: "aud-1" } },
        users: { "ops@acme.com": "viewer" },
      },
    });
    const sign = (claims: Record<string, unknown>, audience = "aud-1", expires = "5m") =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer("https://acme.cloudflareaccess.com")
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(expires)
        .sign(privateKey);
    const call = async (token?: string) =>
      tc.app.fetch(
        new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers: token ? { "cf-access-jwt-assertion": token } : {} }),
      );
    expect((await call(await sign({ email: "ops@acme.com" }))).status).toBe(200);
    expect((await call(await sign({ email: "ops@acme.com" }, "other"))).status).toBe(401);
    expect((await call(await sign({ email: "ops@acme.com" }, "aud-1", "-1m"))).status).toBe(401);
    expect((await call("not.a.jwt")).status).toBe(401);
    expect((await call()).status).toBe(401);
    // No `exp` (an eternal token) is refused.
    const eternal = await new SignJWT({ email: "ops@acme.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://acme.cloudflareaccess.com")
      .setAudience("aud-1")
      .sign(privateKey);
    expect((await call(eternal)).status).toBe(401);
    // Any other algorithm is refused, even with a key Console would accept.
    const { publicKey: ps, privateKey: psPriv } = await generateKeyPair("PS256");
    const ps256 = { ...(await exportJWK(ps)), kid: "k2", alg: "PS256" };
    await using tc2 = await createTestConsole({
      auth: "cloudflare-access",
      cloudflareKeys: createLocalJWKSet({ keys: [ps256] }),
      config: {
        auth: { mode: "cloudflare-access", cloudflare_access: { team: "acme", audience: "aud-1" } },
        users: { "ops@acme.com": "viewer" },
      },
    });
    const psToken = await new SignJWT({ email: "ops@acme.com" })
      .setProtectedHeader({ alg: "PS256", kid: "k2" })
      .setIssuer("https://acme.cloudflareaccess.com")
      .setAudience("aud-1")
      .setExpirationTime("5m")
      .sign(psPriv);
    const psCall = await tc2.app.fetch(
      new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers: { "cf-access-jwt-assertion": psToken } }),
    );
    expect(psCall.status).toBe(401);
  });
});

describe("roles, scopes and the peer role (DESIGN 3.5)", () => {
  it("a viewer reads, a controller controls, only an approve-scoped token answers, a viewer pairing cannot be controlled", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: runners() }));
    const viewer = await tc.as("vic", "viewer");
    const controller = await tc.as("cam", "controller");
    const reader = await tc.token("reader", ["read", "control"]);
    await expect(
      viewer.sessions.start(daemon.daemon_id, { runner: "chat", cwd: testSessionCwd() }),
    ).rejects.toMatchObject({
      code: "console.forbidden",
    });
    const started = await controller.sessions.start(daemon.daemon_id, { runner: "agent", cwd: testSessionCwd() });
    await expect(tc.inbox).toHaveItem({ session: { session_id: started.id } });
    const item = (await reader.inbox.first())!;
    await expect(item.approve()).rejects.toMatchObject({ code: "console.forbidden", details: { needs: "approve" } });
    await expect(viewer.daemons.remove(daemon.daemon_id)).rejects.toMatchObject({ code: "console.forbidden" });
    const approver = await tc.token("bot", ["read", "approve"]);
    const result = await (await approver.inbox.get(item.key)).approve();
    expect(result.item.decision?.by).toMatch(/^peer:vpp_/);
    await expect(tc.receipts).toHaveReceipt("approval_response", { by: "console:token:bot" });

    const viewerPaired = await tc.pairDaemon(createTestSupervisor({ runners: runners() }), { role: "viewer" });
    const admin = await tc.as("ada", "admin");
    await expect(
      admin.sessions.start(viewerPaired.daemon_id, { runner: "chat", cwd: testSessionCwd() }),
    ).rejects.toMatchObject({
      code: "console.forbidden",
      details: { peer_role: "viewer" },
    });
  });
});

describe("sessions over the API (DESIGN 5)", () => {
  it("lists, reads events and a trajectory, and controls with deduped request ids", async () => {
    await using tc = await createTestConsole();
    const set = runners();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: set }));
    const cam = await tc.as("cam", "controller");
    const session = await cam.sessions.start(daemon.daemon_id, {
      runner: "chat",
      cwd: testSessionCwd(),
      idempotency_key: "k1",
      tenant: "acme",
    });
    const again = await cam.sessions.start(daemon.daemon_id, {
      runner: "chat",
      cwd: testSessionCwd(),
      idempotency_key: "k1",
      tenant: "acme",
    });
    expect(again.id).toBe(session.id);
    await until(async () => (await cam.sessions.get(daemon.daemon_id, session.id)).session.status === "waiting_input");
    await cam.sessions.input(daemon.daemon_id, session.id, { text: "go" }, "req-1");
    await cam.sessions.input(daemon.daemon_id, session.id, { text: "go" }, "req-1");
    await until(async () => (await cam.sessions.get(daemon.daemon_id, session.id)).session.status === "exited");
    expect(set[1]!.runs[0]!.inputs).toEqual(["go"]);
    const events = await cam.sessions.events(daemon.daemon_id, session.id, { after_seq: 0 });
    expect(events.events.some((e) => e.event.type === "message")).toBe(true);
    const trajectory = await cam.sessions.trajectory(daemon.daemon_id, session.id);
    expect(trajectory.$schema).toContain("trajectory/v1");
    const list = await cam.sessions.list({ tenant: "acme" });
    expect(list.sessions.map((s) => s.id)).toEqual([session.id]);
    // One receipt per input request (a repeat of the same request id is not a second one), naming the session.
    await expect(tc.receipts).toHaveReceipt("operator_action", {
      action: "session_input",
      input_bytes: 2,
      session_id: session.id,
      daemon_id: daemon.daemon_id,
    });
    const receipts = await cam.receipts.list({ kind: "operator_action" });
    expect(JSON.stringify(receipts)).not.toContain('"go"');
    expect(receipts.filter((r) => r.action === "session_input")).toHaveLength(1);
    // A byte count only: no digest of the input, which would reveal short typed secrets.
    expect(receipts.find((r) => r.action === "session_input")).not.toHaveProperty("input_digest");
    // The daemon refuses input to an ended session: its own code, a 4xx, never a 502.
    await expect(cam.sessions.input(daemon.daemon_id, session.id, { text: "late" })).rejects.toMatchObject({
      code: expect.stringMatching(/^daemon\./),
      status: expect.any(Number),
    });
    await expect(
      cam.request("POST", `/api/v1/daemons/${daemon.daemon_id}/sessions`, {
        body: { runner: "chat", cwd: testSessionCwd(), idempotency_key: "z", env: { A: "1" } },
      }),
    ).rejects.toMatchObject({ code: "console.invalid_request" });
  });
});

describe("adversarial: HITL hooks (DESIGN 11 row 9)", () => {
  async function hitlSetup() {
    const tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const added = await admin.sources.add({
      kind: "hitl",
      name: "refunds",
      reply_url: "http://gate.test/hitl/console",
      protocol: "webhook",
    });
    return { tc, admin, sourceId: added.source.id, webhook: added.webhook! };
  }
  const request = (approvalId = "apr_1", extra: Record<string, unknown> = {}) => ({
    type: "approval.requested",
    timestamp: "2026-01-01T00:00:00.000Z",
    data: {
      approval_id: approvalId,
      tool: "issue_refund",
      args: { amount: 900 },
      args_digest: `sha256:${"a".repeat(64)}`,
      digest: `sha256:${"b".repeat(64)}`,
      risk: 10,
      rules: ["large"],
      reason: "Refunds over $50 need a human",
      requester: "agent-1",
      tenant: "acme",
      expires_at: "2026-01-01T01:00:00.000Z",
      approver: "finance",
      to: null,
      edits: true,
      answers: ["approve", "deny"],
      links: { approve: "https://gate.example/a?t=SECRET" },
      ...extra,
    },
  });

  it("accepts a signed delivery once, drops links, and refuses forged, replayed, stale, oversized and unknown", async () => {
    const { tc, admin, sourceId, webhook } = await hitlSetup();
    await using _ = tc;
    const post = async (body: string, headers: Record<string, string>, source = sourceId) =>
      tc.fetch(`/hooks/hitl/${source}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
    const body = JSON.stringify(request());
    const now = Math.floor(tc.clock.now() / 1000);
    const signed = await standardWebhookHeaders(webhook.secret, "msg_1", now, body);
    expect((await post(body, signed)).status).toBe(200);
    expect(((await (await post(body, signed)).json()) as { duplicate?: boolean }).duplicate).toBe(true);
    const item = tc.inbox.items()[0]!;
    expect(JSON.stringify(item)).not.toContain("SECRET");
    expect(item.can_edit).toBe(false); // edits are never offered without H6's explicit redacted: false
    expect(item.reason).toEqual({ text: "Refunds over $50 need a human", from: "policy" });
    const forged = await standardWebhookHeaders(`whsec_${Buffer.alloc(24, 9).toString("base64")}`, "msg_2", now, body);
    expect((await post(body, forged)).status).toBe(401);
    const tampered = JSON.stringify(request("apr_2"));
    expect((await post(tampered, signed)).status).toBe(401);
    const stale = await standardWebhookHeaders(webhook.secret, "msg_3", now - 600, body);
    expect((await post(body, stale)).status).toBe(401);
    expect((await post("x".repeat(1_000_001), signed)).status).toBe(413);
    expect((await post(body, signed, "hsrc_unknown")).status).toBe(404);
    const garbage = '{"type":"approval.requested","data":{}}';
    expect((await post(garbage, await standardWebhookHeaders(webhook.secret, "msg_4", now, garbage))).status).toBe(400);
    const decided = JSON.stringify({
      type: "approval.decided",
      data: { approval_id: "apr_1", status: "denied", decided_by: "slack:U1", decided_at: "2026-01-01T00:01:00.000Z" },
    });
    expect((await post(decided, await standardWebhookHeaders(webhook.secret, "msg_5", now, decided))).status).toBe(200);
    expect(tc.inbox.items()[0]?.status).toBe("denied");
    const pull = await tc.fetch(`/hooks/hitl/${sourceId}/approvals/apr_1`, {
      headers: await standardWebhookHeaders(webhook.secret, "msg_6", now, "GET approvals/apr_1"),
    });
    expect(((await pull.json()) as { items: { status: string }[] }).items[0]?.status).toBe("denied");
    expect((await tc.fetch(`/hooks/hitl/${sourceId}/approvals/apr_1`)).status).toBe(401);
    // The signature binds the approval id: a captured pull cannot be replayed for another approval.
    const replayed = await tc.fetch(`/hooks/hitl/${sourceId}/approvals/apr_2`, {
      headers: await standardWebhookHeaders(webhook.secret, "msg_7", now, "GET approvals/apr_1"),
    });
    expect(replayed.status).toBe(401);
    // An empty tenant never reaches the default chain.
    const empty = JSON.stringify({
      type: "approval.requested",
      data: { ...JSON.parse(body).data, approval_id: "apr_9", tenant: "" },
    });
    expect((await post(empty, await standardWebhookHeaders(webhook.secret, "msg_8", now, empty))).status).toBe(400);
    // An approver offered only "deny" can only deny from Console.
    const denyOnly = JSON.stringify(request("apr_10", { answers: ["deny"] }));
    const res = await post(denyOnly, await standardWebhookHeaders(webhook.secret, "msg_9", now, denyOnly));
    const { key } = (await res.json()) as { key: string };
    const only = tc.inbox.items().find((i) => i.key === key)!;
    expect(only.answers).toEqual(["deny"]);
    await expect(admin.inbox.answer(key, { answer: "approve", digest: only.digest })).rejects.toMatchObject({
      code: "console.invalid_request",
      details: { answers: ["deny"] },
    });
  });

  it("retries an unreachable gate with the same bytes and message id, then records answer_undelivered and assumes nothing", async () => {
    const { tc, admin, sourceId, webhook } = await hitlSetup();
    await using _ = tc;
    const body = JSON.stringify(request("apr_9", { expires_at: "2026-01-01T00:05:00.000Z" }));
    await tc.fetch(`/hooks/hitl/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await standardWebhookHeaders(webhook.secret, "m", Math.floor(tc.clock.now() / 1000), body)),
      },
      body,
    });
    const item = (await admin.inbox.first())!;
    const result = await item.approve();
    expect(result.outcome).toBe("sending");
    for (let i = 0; i < 12; i++) await tc.advance(30_000);
    const final = await admin.inbox.get(item.key);
    expect(final.status).toBe("pending");
    expect(final.delivery).toMatchObject({ state: "failed", error: { code: "console.source_unreachable" } });
    await expect(tc.receipts).toHaveReceipt("operator_action", { action: "answer_undelivered", approval_id: "apr_9" });
    expect(tc.app.services.db.get<{ attempts: number }>("SELECT attempts FROM outbox")!.attempts).toBeGreaterThan(1);
  });
});

describe("adversarial: daemon approvals", () => {
  it("two users answer the same item: the daemon's compare and set decides and the loser sees who won", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: runners() }));
    await daemon.start("agent");
    await expect(tc.inbox).toHaveItem({ status: "pending" });
    const dana = await tc.as("dana", "controller");
    const sam = await tc.as("sam", "controller");
    const [a, b] = await Promise.all([dana.inbox.first(), sam.inbox.first()]);
    const results = await Promise.allSettled([a!.approve(), b!.deny()]);
    const outcomes = results.map((r) =>
      r.status === "fulfilled" ? r.value.outcome : (r.reason as ConsoleApiError).code,
    );
    expect(outcomes).toContain("decided");
    expect(outcomes.some((o) => o === "conflict" || o === "console.not_answerable")).toBe(true);
  });

  it("refuses a stale digest and an offline daemon, and keeps the approval open", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: runners() }));
    await daemon.start("agent");
    await expect(tc.inbox).toHaveItem({ status: "pending" });
    const dana = await tc.as("dana", "controller");
    const item = (await dana.inbox.first())!;
    await expect(
      dana.inbox.answer(item.key, { answer: "approve", digest: `sha256:${"0".repeat(64)}` }),
    ).rejects.toMatchObject({
      code: "console.digest_mismatch",
    });
    await expect(
      dana.inbox.answer(item.key, { answer: "approve", digest: item.digest, reason: "\ud800" }),
    ).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    daemon.faults.drop();
    await expect(item.approve()).rejects.toMatchObject({ code: "console.daemon_offline" });
    expect((await dana.inbox.get(item.key)).status).toBe("pending");
  });
});
