import { createTestSupervisor, exit, fakeRunner, output } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import type { DaemonTransport } from "../src/daemons/transport.js";
import { createTestConsole, until } from "../src/testing/index.js";
import { FAKE_ANTHROPIC_KEY, FAKE_ANTHROPIC_PREFIX } from "./support/fake-secrets.js";

/** Regression tests for the final adversarial review: H3, M3. */
describe("review: redaction on every read path (H3)", () => {
  it("redacts events read through from the daemon when the cache does not hold them", async () => {
    await using tc = await createTestConsole({
      cache: { output: false },
      redact: (event) => (event.type === "output" && "data" in event && event.data?.includes("drop-me") ? null : event),
    });
    const supervisor = createTestSupervisor({
      runners: [fakeRunner("leaky", [output(`key ${FAKE_ANTHROPIC_KEY}\n`), output("drop-me\n"), exit(0)])],
      clock: tc.clock,
    });
    const daemon = await tc.pairDaemon(supervisor);
    const session = await daemon.start("leaky");
    await session.result();
    const admin = await tc.as("ada", "admin");
    await until(async () => (await admin.sessions.list()).sessions[0]?.status === "exited" || undefined);
    const { events } = await admin.sessions.events(daemon.daemon_id, session.id);
    const text = JSON.stringify(events);
    expect(text).toContain("[redacted:api_key]");
    expect(text).not.toContain(FAKE_ANTHROPIC_PREFIX);
    expect(text).not.toContain("drop-me");
    const trajectory = JSON.stringify(await admin.sessions.trajectory(daemon.daemon_id, session.id));
    expect(trajectory).not.toContain(FAKE_ANTHROPIC_PREFIX);
  });
});

describe("review: answers never wait behind reads (M3)", () => {
  it("keeps a priority lane for approval.respond and control when reads fill the normal lane", async () => {
    await using tc = await createTestConsole();
    const resolved: string[] = [];
    const answer = (type: string) => {
      resolved.push(type);
      return { approval_id: "apr_00000000000000000000000001", decision: "allow", resolved_by: "local" };
    };
    const transport: DaemonTransport = {
      state: { status: "online", path: "direct" },
      open: async () => {},
      request: (body) =>
        body.type === "session.events"
          ? new Promise(() => {}) // a read that never finishes
          : Promise.resolve(
              (body.type === "hello"
                ? {
                    protocol: "viewport.daemon/v1",
                    daemon: { id: "vpd_x", name: "x", version: "0" },
                    role: "controller",
                    runners: [],
                    child_isolation: "none",
                  }
                : body.type === "ping"
                  ? { at: new Date(tc.clock.now()).toISOString() }
                  : body.type === "sessions.list"
                    ? { sessions: [], more: false }
                    : answer(body.type)) as never,
            ),
      onPush: () => () => {},
      onState: () => () => {},
      close: async () => {},
    };
    const { registry, hub } = tc.app.services;
    await registry.upsert({ daemon_id: "vpd_x", public_key_b64: "k", peer_id: "vpp_me", role: "controller" });
    await hub.adopt("vpd_x", transport);
    for (let i = 0; i < 12; i++)
      void hub
        .request("vpd_x", { type: "session.events", session_id: "ses_00000000000000000000000001", after_seq: 0 })
        .catch(() => {});
    await hub.request("vpd_x", {
      type: "approval.respond",
      approval_id: "apr_00000000000000000000000001",
      decision: "allow",
    });
    expect(resolved).toEqual(["approval.respond"]);
  });

  it("limits daemon reads per principal", async () => {
    await using tc = await createTestConsole({ cache: { output: false } });
    const supervisor = createTestSupervisor({
      runners: [fakeRunner("chat", [output("x\n"), exit(0)])],
      clock: tc.clock,
    });
    const daemon = await tc.pairDaemon(supervisor);
    const session = await daemon.start("chat");
    await session.result();
    const admin = await tc.as("ada", "admin");
    await until(async () => (await admin.sessions.list()).sessions[0]?.status === "exited" || undefined);
    daemon.faults.pause();
    const reads = Array.from({ length: 4 }, () => admin.sessions.events(daemon.daemon_id, session.id).catch((e) => e));
    await new Promise((r) => setTimeout(r, 10));
    await expect(admin.sessions.events(daemon.daemon_id, session.id)).rejects.toMatchObject({
      code: "console.rate_limited",
    });
    daemon.faults.resume();
    for (const r of await Promise.all(reads)) expect(r).toHaveProperty("events");
  });
});

describe("review: approval.get is bounded (LOW)", () => {
  it("refuses an action larger than the cap or one that needs too many chunks", async () => {
    await using tc = await createTestConsole();
    const { MAX_APPROVAL_BYTES, MAX_APPROVAL_CHUNKS } = await import("../src/daemons/hub.js");
    const digest = `sha256:${"a".repeat(64)}`;
    let calls = 0;
    const chunkOf = (total: number, chunk: string, more: boolean) => {
      calls++;
      return { action_digest: digest, total_bytes: total, chunk_b64: chunk, more };
    };
    const make = (total: number, chunk: string, more: boolean): DaemonTransport => ({
      state: { status: "online", path: "direct" },
      open: async () => {},
      request: (body) =>
        Promise.resolve(
          (body.type === "hello"
            ? {
                protocol: "viewport.daemon/v1",
                daemon: { id: "vpd_y", name: "y", version: "0" },
                role: "controller",
                runners: [],
                child_isolation: "none",
              }
            : body.type === "ping"
              ? { at: new Date(tc.clock.now()).toISOString() }
              : body.type === "sessions.list"
                ? { sessions: [], more: false }
                : chunkOf(total, chunk, more)) as never,
        ),
      onPush: () => () => {},
      onState: () => () => {},
      close: async () => {},
    });
    const { registry, hub } = tc.app.services;
    await registry.upsert({ daemon_id: "vpd_y", public_key_b64: "k", peer_id: "vpp_me", role: "controller" });
    await hub.adopt("vpd_y", make(MAX_APPROVAL_BYTES + 1, "AA", true));
    await expect(hub.approvalAction("vpd_y", "apr_00000000000000000000000001", digest)).rejects.toMatchObject({
      code: "console.daemon_error",
    });
    await hub.adopt("vpd_y", make(10, "AA", true));
    calls = 0;
    await expect(hub.approvalAction("vpd_y", "apr_00000000000000000000000001", digest)).rejects.toMatchObject({
      details: { max_chunks: MAX_APPROVAL_CHUNKS },
    });
    expect(calls).toBe(MAX_APPROVAL_CHUNKS);
  });
});
