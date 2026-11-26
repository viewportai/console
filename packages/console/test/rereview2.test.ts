import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DaemonTransport } from "../src/daemons/transport.js";
import { createTestConsole, TEST_CONSOLE_URL } from "../src/testing/index.js";

/** Regression tests for the second re-review (M2, M3, M4, L1). */
const SECRET = "Bearer abcdefghijklmnopqrstuvwxyz0123456789";
const RAW = "abcdefghijklmnopqrstuvwxyz0123456789";

describe("second re-review M2: every SessionInfo write is redacted", () => {
  it("a stop response never stores or returns a raw SessionInfo", async () => {
    const { createTestSupervisor, exit, fakeRunner, waitForInput } = await import("@viewportai/daemon/testing");
    const { until } = await import("../src/testing/index.js");
    await using tc = await createTestConsole();
    const supervisor = createTestSupervisor({
      runners: [fakeRunner("chat", [waitForInput(), exit(0)])],
      clock: tc.clock,
    });
    const daemon = await tc.pairDaemon(supervisor);
    const session = await daemon.start("chat", { attributes: { auth: SECRET } });
    const cam = await tc.as("cam", "controller");
    await until(async () => (await cam.sessions.list()).sessions.find((s) => s.id === session.id));
    const stopped = await cam.sessions.stop(daemon.daemon_id, session.id);
    expect(JSON.stringify(stopped)).not.toContain(RAW);
    const viewer = await tc.as("vic", "viewer");
    expect(JSON.stringify(await viewer.sessions.list())).not.toContain(RAW);
    expect(JSON.stringify(await viewer.sessions.get(daemon.daemon_id, session.id))).not.toContain(RAW);
  });

  it("guard: only the hub's applySession writes SessionInfo", () => {
    const src = path.join(import.meta.dirname, "../src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) walk(file);
        else if (
          file.endsWith(".ts") &&
          !file.endsWith(path.join("daemons", "hub.ts")) &&
          !file.endsWith("session-store.ts")
        )
          if (/\bsessions\.apply\(/.test(fs.readFileSync(file, "utf8"))) offenders.push(path.relative(src, file));
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
    const hub = fs.readFileSync(path.join(src, "daemons", "hub.ts"), "utf8");
    expect(hub.match(/\bsessions\.apply\(/g)).toHaveLength(1);
  });
});

describe("second re-review M3: approval reasons, rebuilt approvals and dropped events", () => {
  it("redacts reasons, marks rebuilt approvals redacted, and keeps approvals whose event a hook drops", async () => {
    const { until } = await import("../src/testing/index.js");
    // Drop every approval_requested event for the "drop" tool; the built-in redaction does the rest.
    await using tc = await createTestConsole({
      redact: (event) => (event.type === "approval_requested" && event.action.tool_name === "drop" ? null : event),
    });
    const sid = "ses_00000000000000000000000001";
    const at = "2026-11-25T12:00:00.000Z";
    const expires = "2099-01-01T00:00:00.000Z";
    const approval = (i: number) => ({
      approval_id: `apr_000000000000000000000000${String(i).padStart(2, "0")}`,
      action: { tool_name: i === 9 ? "drop" : "Bash", args: { command: `curl -H 'Authorization: ${SECRET}' ${i}` } },
      action_digest: `sha256:${String(i).repeat(64).slice(0, 64)}`,
      reason: `uses ${SECRET}`,
      requested_at: at,
      expires_at: expires,
    });
    const all = Array.from({ length: 10 }, (_, i) => approval(i));
    // A session with 10 open approvals: the summary lists 8, Console rebuilds the rest from events.
    const info = {
      id: sid,
      runner: "agent",
      cwd: "/tmp",
      status: "waiting_approval",
      created_at: at,
      last_seq: 10,
      pending_approvals: all.slice(0, 8),
      pending_approvals_count: 10,
    };
    const answered: string[] = [];
    const respond = (b: { approval_id: string; decision: string }) => {
      answered.push(b.approval_id);
      return { approval_id: b.approval_id, decision: b.decision, resolved_by: "console" };
    };
    const transport: DaemonTransport = {
      state: { status: "online", path: "direct" },
      open: async () => {},
      request: (body) => {
        const data =
          body.type === "hello"
            ? {
                protocol: "viewport.daemon/v1",
                daemon: { id: "vpd_m3", name: "m3", version: "0" },
                role: "controller",
                runners: [{ name: "agent", capabilities: { updated_input: true, approvals: true } }],
                child_isolation: "none",
              }
            : body.type === "ping"
              ? { at: new Date().toISOString() }
              : body.type === "sessions.list"
                ? { sessions: [info], more: false }
                : body.type === "session.events"
                  ? {
                      events: all.map((p, i) => ({
                        session_id: sid,
                        seq: i + 1,
                        at,
                        event: {
                          type: "approval_requested",
                          approval_id: p.approval_id,
                          action: p.action,
                          action_digest: p.action_digest,
                          reason: p.reason,
                          expires_at: p.expires_at,
                        },
                      })),
                      earliest_seq: 1,
                      latest_seq: 10,
                      more: false,
                    }
                  : body.type === "approval.respond"
                    ? respond(body as unknown as { approval_id: string; decision: string })
                    : {};
        return Promise.resolve(data as never);
      },
      onPush: () => () => {},
      onState: () => () => {},
      close: async () => {},
    };
    const { registry, hub } = tc.app.services;
    await registry.upsert({ daemon_id: "vpd_m3", public_key_b64: "k", peer_id: "vpp_me", role: "controller" });
    await hub.adopt("vpd_m3", transport);
    const items = await until(() => (tc.inbox.items().length >= 10 ? tc.inbox.items() : undefined));
    for (const item of items) {
      expect(JSON.stringify(item)).not.toContain(RAW);
      expect(item.redacted).toBe(true);
      expect(item.can_edit).toBe(false);
    }
    expect(JSON.stringify(tc.app.services.sessions.get("vpd_m3", sid))).not.toContain(RAW);
    const dropped = items.find((i) => i.action.tool_name === "drop")!;
    expect(dropped.action.args).toEqual({});
    // Still answerable: a deny reaches the daemon.
    const cam = await tc.as("cam", "controller");
    await cam.inbox.answer(dropped.key, { answer: "deny", digest: dropped.digest });
    await until(() => answered.includes(dropped.approval_id) || undefined);
  });
});

describe("second re-review M4: the re-pair probe never dials a forbidden target", () => {
  it("refuses a metadata direct target in session-mode connect and in the probe", async () => {
    const { clientNetwork } = await import("../src/daemons/client-network.js");
    const { loadOrCreateIdentity, memoryVault } = await import("../src/store/identity.js");
    const identity = await loadOrCreateIdentity(memoryVault());
    const network = clientNetwork({
      store: { get: async () => undefined, set: async () => {}, list: async () => [], delete: async () => {} },
    });
    const probe = network.connect(
      {
        daemonId: "vpd_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        publicKeyB64: "a".repeat(43),
        directUrl: "ws://169.254.169.254/v1/connect",
        probe: true,
      },
      identity,
    );
    await expect(probe.open()).rejects.toMatchObject({ message: expect.stringContaining("will not dial") });
    await probe.close();
  });
});

describe("second re-review L1: removing a user is a grant of default_role", () => {
  it("an approve-less admin cannot remove a proxy user when default_role carries approve", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          default_role: "controller",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "eve@example.com": "viewer" },
      },
    });
    const { token } = await tc.app.services.auth.createToken("ops", ["read", "control", "admin"], { createdBy: "t" });
    const res = await tc.app.fetch(
      new Request(`${TEST_CONSOLE_URL}/api/v1/users/eve@example.com`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { details: { scopes: string[] } }).details.scopes).toEqual(["approve"]);
    const ada = await tc.token("ada", ["read", "control", "approve", "admin"]);
    expect(await ada.request("DELETE", "/api/v1/users/eve@example.com")).toEqual({});
  });
});
