import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeClock } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { cidrList, headerProof, isTrusted, tailscaleSocket } from "../src/auth/proxy.js";
import { EventCache } from "../src/cache/event-cache.js";
import { backoff, isoNow, sleep, systemClock } from "../src/clock.js";
import { SessionStore } from "../src/daemons/session-store.js";
import { assertDialable, forbiddenAddress } from "../src/daemons/ssrf.js";
import { ConsoleError, isConsoleError, toConsoleError } from "../src/errors.js";
import { LIVE_LIMITS, LiveConnection, type LiveSocket } from "../src/server/live.js";
import { Database } from "../src/store/db.js";
import { createTestConsole } from "../src/testing/index.js";
import { Emitter } from "../src/util/emitter.js";
import {
  fromBase64Url,
  randomSecret,
  timingSafeEqualText,
  toBase32,
  toBase64Url,
  toHex,
} from "../src/util/encoding.js";
import { codePoints, isValidReason } from "../src/util/text.js";
import { FAKE_ANTHROPIC_KEY_SHORT } from "./support/fake-secrets.js";

describe("small pieces", () => {
  it("clock: sleep, abort, backoff, system clock", async () => {
    const clock = new FakeClock();
    const done = sleep(clock, 100);
    clock.advance(100);
    await done;
    const controller = new AbortController();
    const aborted = sleep(clock, 100, controller.signal);
    controller.abort(new Error("stop"));
    await expect(aborted).rejects.toThrow("stop");
    await expect(sleep(clock, 1, controller.signal)).rejects.toThrow("stop");
    expect(backoff(0, { baseMs: 1000, capMs: 60_000, random: () => 0.99 })).toBe(1000);
    expect(backoff(10, { baseMs: 1000, capMs: 60_000, random: () => 0.5 })).toBe(30_000);
    const t = systemClock.setTimeout(() => {}, 10_000);
    systemClock.clearTimeout(t);
    expect(isoNow(clock)).toBe("2026-01-01T00:00:00.100Z");
  });

  it("encoding and text helpers", () => {
    expect(toBase64Url(new Uint8Array([251, 255]))).toBe("-_8");
    expect(fromBase64Url("-_8")).toEqual(new Uint8Array([251, 255]));
    expect(() => fromBase64Url("a")).toThrow();
    expect(() => fromBase64Url("a+b")).toThrow();
    expect(toBase32(new Uint8Array([0xff]))).toBe("74");
    expect(toHex(new Uint8Array([1, 171]))).toBe("01ab");
    expect(randomSecret()).toHaveLength(43);
    expect(timingSafeEqualText("abc", "abc")).toBe(true);
    expect(timingSafeEqualText("abc", "abd")).toBe(false);
    expect(timingSafeEqualText("abc", "abcd")).toBe(false);
    expect(codePoints("é😀")).toBe(2);
    expect(isValidReason("x".repeat(2001))).toBe(false);
  });

  it("errors map to statuses and wrap unknown throws", () => {
    const e = new ConsoleError("console.not_found", "gone", { details: { a: 1 } });
    expect(e.status).toBe(404);
    expect(e.toJSON()).toEqual({ code: "console.not_found", message: "gone", details: { a: 1 } });
    expect(isConsoleError(e, "console.not_found")).toBe(true);
    expect(isConsoleError(e, "console.conflict")).toBe(false);
    expect(toConsoleError(new Error("x")).code).toBe("console.internal");
    expect(toConsoleError(e)).toBe(e);
  });

  it("emitter isolates listener failures", () => {
    const emitter = new Emitter<{ a: number }>();
    const seen: number[] = [];
    emitter.on("a", () => {
      throw new Error("bad listener");
    });
    const off = emitter.on("a", (n) => seen.push(n));
    emitter.emit("a", 1);
    expect(emitter.size).toBe(2);
    off();
    emitter.emit("a", 2);
    expect(seen).toEqual([1]);
  });
});

describe("SSRF guard (DESIGN 4.2)", () => {
  it("refuses link-local, metadata and unspecified addresses; allows loopback and private ranges", async () => {
    for (const bad of [
      "169.254.169.254",
      "0.0.0.0",
      "fe80::1",
      "::",
      "fd00:ec2::254",
      "::ffff:169.254.169.254",
      "[fe80::1%en0]",
      "0.1.2.3",
      "100.100.100.200",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "::169.254.169.254",
      "::a9fe:a9fe",
      "2002:a9fe:a9fe::1",
      "2002:6464:64c8::",
      "64:ff9b:1::a9fe:a9fe",
      "64:ff9b:1:abcd::1",
    ])
      expect(forbiddenAddress(bad), bad).toBeDefined();
    for (const ok of [
      "127.0.0.1",
      "10.0.0.12",
      "192.168.1.2",
      "::1",
      "fd12::1",
      "example.com",
      "::10.0.0.12",
      "2002:0a00:000c::1",
      "64:ff9b::a00:c",
    ])
      expect(forbiddenAddress(ok), ok).toBeUndefined();
    await expect(assertDialable("ws://10.0.0.12:7070/v1/connect")).resolves.toBeUndefined();
    await expect(assertDialable("http://10.0.0.12/")).rejects.toMatchObject({ code: "console.pair_target_forbidden" });
    await expect(assertDialable("not a url")).rejects.toMatchObject({ code: "console.pair_target_forbidden" });
    await expect(assertDialable("ws://metadata.internal/", async () => ["169.254.169.254"])).rejects.toMatchObject({
      code: "console.pair_target_forbidden",
    });
    await expect(assertDialable("wss://relay.example/", async () => ["203.0.113.5"])).resolves.toBeUndefined();
    await expect(
      assertDialable("ws://nowhere.invalid/", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toMatchObject({ code: "console.pair_unreachable", details: { reason: "unreachable" } });
  });
});

describe("proxy proof helpers", () => {
  it("parses CIDRs and refuses malformed entries", async () => {
    const list = cidrList(["10.0.0.0/8", "fd00::/8", "192.168.1.1"]);
    expect(isTrusted(list, "10.9.9.9")).toBe(true);
    expect(isTrusted(list, "fd00::5")).toBe(true);
    expect(isTrusted(list, "192.168.1.1")).toBe(true);
    expect(isTrusted(list, "192.168.1.2")).toBe(false);
    expect(isTrusted(list, undefined)).toBe(false);
    expect(isTrusted(list, "not-an-ip")).toBe(false);
    expect(() => cidrList(["nope/8"])).toThrow(/not an address/);
    const proof = headerProof({ secret: "s".repeat(20), trustedProxies: ["127.0.0.1"], identityHeader: "x-user" });
    expect(
      await proof({
        headers: new Headers({ "x-viewport-proxy-secret": "s".repeat(20), "x-user": " " }),
        remoteAddress: "127.0.0.1",
      }),
    ).toBeUndefined();
    expect(await tailscaleSocket("/nonexistent/tailscaled.sock").whois("100.64.0.1:1")).toBeUndefined();
  });
});

describe("session store and event cache", () => {
  const info = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    runner: "chat",
    cwd: "/",
    status: "running" as const,
    created_at: `2026-01-01T00:00:0${id.at(-1)}.000Z`,
    last_seq: 1,
    pending_approvals: [],
    ...extra,
  });

  it("filters, pages, scopes and prunes sessions", () => {
    const db = Database.open(":memory:");
    const store = new SessionStore(db, () => "2026-01-01T00:00:00.000Z");
    store.apply("vpd_a", info("ses_1", { tenant: "acme" }));
    store.apply("vpd_a", info("ses_2", { status: "exited", ended_at: "2026-01-01T00:00:00.000Z" }));
    store.apply("vpd_b", info("ses_3", { status: "waiting_approval", tenant: "acme" }));
    expect(store.list({ scope: null }).sessions.map((s) => s.id)).toEqual(["ses_3", "ses_2", "ses_1"]);
    expect(store.list({ scope: null, limit: 1 })).toMatchObject({ more: true });
    expect(store.list({ scope: null, before: "ses_3" }).sessions.map((s) => s.id)).toEqual(["ses_2", "ses_1"]);
    expect(store.list({ scope: null, daemon_id: "vpd_b" }).sessions).toHaveLength(1);
    expect(store.list({ scope: null, status: ["exited"] }).sessions.map((s) => s.id)).toEqual(["ses_2"]);
    expect(store.list({ scope: null, pending_approvals: true }).sessions.map((s) => s.id)).toEqual(["ses_3"]);
    expect(store.list({ scope: ["acme"] }).sessions).toHaveLength(2);
    expect(store.list({ scope: [] }).sessions).toHaveLength(0);
    expect(store.list({ scope: null, tenant: "acme" }).sessions).toHaveLength(2);
    expect(store.pending("vpd_b")).toHaveLength(1);
    expect(store.prune("2026-02-01T00:00:00.000Z")).toEqual([{ daemon_id: "vpd_a", session_id: "ses_2" }]);
    store.forgetDaemon("vpd_a");
    expect(store.count("vpd_a")).toBe(0);
  });

  const record = (seq: number, event: Record<string, unknown>, session = "ses_1") => ({
    session_id: session,
    seq,
    at: "2026-01-01T00:00:00.000Z",
    event: event as never,
  });

  it("caps output, honors output: false, redaction hooks, byte and rate quotas", () => {
    const db = Database.open(":memory:");
    const clock = new FakeClock();
    const capped = new EventCache(db, clock, { maxOutputBytesPerSession: 60 });
    const fresh = capped.ingest("vpd_a", [
      record(1, { type: "output", stream: "pty", data: "x".repeat(10) }),
      record(2, { type: "output", stream: "pty", data: "y".repeat(80) }),
      record(3, {
        type: "message",
        message_id: "m",
        role: "assistant",
        content: `key ${FAKE_ANTHROPIC_KEY_SHORT}`,
      }),
    ]);
    expect(fresh).toHaveLength(3);
    expect(capped.read("vpd_a", "ses_1").map((e) => e.seq)).toEqual([1, 3]);
    expect(JSON.stringify(capped.read("vpd_a", "ses_1"))).toContain("[redacted:api_key]");
    expect(capped.cursor("vpd_a", "ses_1")).toMatchObject({ contiguous_through: 3, holes: [] });
    expect(capped.ingest("vpd_a", [record(1, { type: "status", status: "running", previous: null })])).toHaveLength(0);

    const noOutput = new EventCache(Database.open(":memory:"), clock, { output: false, redact: () => null });
    expect(noOutput.ingest("vpd_a", [record(1, { type: "output", stream: "pty", data: "x" })])).toHaveLength(0);
    expect(noOutput.cursor("vpd_a", "ses_1").contiguous_through).toBe(1);
    expect(noOutput.cachesOutput).toBe(false);

    const raw = new EventCache(Database.open(":memory:"), clock, { redact: false });
    raw.ingest("vpd_a", [
      record(1, { type: "message", message_id: "m", role: "user", content: "Bearer abcdefghijklmnopqrstuv" }),
    ]);
    expect(JSON.stringify(raw.read("vpd_a", "ses_1"))).toContain("abcdefghijklmnopqrstuv");

    const small = new EventCache(Database.open(":memory:"), clock, {
      maxBytesPerDaemon: 100,
      writeRate: { perSecond: 1, burst: 2 },
    });
    small.ingest("vpd_a", [record(1, { type: "message", message_id: "m", role: "user", content: "z".repeat(200) })]);
    expect(small.quota("vpd_a")).toEqual({ over: true, reason: "bytes" });
    small.ingest(
      "vpd_b",
      [1, 2, 3].map((n) => record(n, { type: "status", status: "running", previous: null })),
    );
    expect(small.quota("vpd_b")).toEqual({ over: true, reason: "rate" });
    expect(small.cursor("vpd_b", "ses_1").holes).toEqual([]);
    expect(small.cursor("vpd_b", "ses_1").contiguous_through).toBe(2);
    small.compact("vpd_b", "ses_1", 3, 3);
    expect(small.cursor("vpd_b", "ses_1").compacted).toBe(1);
    small.forgetSession("vpd_b", "ses_1");
    small.forgetDaemon("vpd_a");
    expect(small.quota("vpd_a")).toEqual({ over: false });
  });
});

describe("live connection backpressure (DESIGN 5.2)", () => {
  it("coalesces output, holds it above 4 MiB, reports the lag on resume, and closes above 16 MiB", async () => {
    await using tc = await createTestConsole();
    const s = tc.app.services;
    s.sessions.apply("vpd_x", {
      id: "ses_1",
      runner: "chat",
      cwd: "/",
      status: "running",
      created_at: "2026-01-01T00:00:00.000Z",
      last_seq: 0,
      pending_approvals: [],
    });
    const sent: string[] = [];
    const socket: LiveSocket & { bufferedAmount: number; closed?: [number, string] } = {
      bufferedAmount: 0,
      send: (t) => sent.push(t),
      close: (code, reason) => {
        socket.closed = [code, reason];
      },
    };
    const live = new LiveConnection(socket, s.system, s);
    await live.receive("not json");
    await live.receive(JSON.stringify({ type: "subscribe" }));
    await live.receive(JSON.stringify({ type: "subscribe", id: "1", topic: "nope" }));
    await live.receive(
      JSON.stringify({ type: "subscribe", id: "s", topic: "session", daemon_id: "vpd_x", session_id: "ses_1" }),
    );
    await live.receive(JSON.stringify({ type: "subscribe", id: "s", topic: "inbox" }));
    expect(sent.filter((m) => m.includes('"ok":false'))).toHaveLength(4);
    const emit = (seq: number, type = "output") =>
      s.hub.events.emit("event", {
        daemon_id: "vpd_x",
        record: {
          session_id: "ses_1",
          seq,
          at: "2026-01-01T00:00:00.000Z",
          event: (type === "output"
            ? { type, stream: "pty", data: "x" }
            : { type: "status", status: "running", previous: null }) as never,
        },
      });
    const before = sent.length;
    emit(1);
    emit(2);
    expect(sent.length).toBe(before);
    tc.clock.advance(LIVE_LIMITS.coalesceMs);
    expect(sent.length).toBe(before + 2);
    socket.bufferedAmount = LIVE_LIMITS.stopOutputAbove + 1;
    emit(3, "status");
    emit(4);
    emit(5);
    tc.clock.advance(LIVE_LIMITS.coalesceMs);
    expect(sent.filter((m) => m.includes('"seq":4'))).toHaveLength(0);
    socket.bufferedAmount = 0;
    live.drained();
    expect(JSON.parse(sent.at(-1)!)).toMatchObject({ type: "session.lagged", skipped_from_seq: 4, resume_from_seq: 6 });
    await live.receive(JSON.stringify({ type: "unsubscribe", id: "s" }));
    socket.bufferedAmount = LIVE_LIMITS.closeAbove + 1;
    await live.receive(JSON.stringify({ type: "subscribe", id: "d", topic: "daemons" }));
    expect(socket.closed).toEqual([4013, "console.slow_consumer"]);
  });
});

describe("live topics (DESIGN 5.2)", () => {
  it("scopes session, daemon and inbox updates per principal and subscription", async () => {
    await using tc = await createTestConsole();
    const s = tc.app.services;
    const info = (id: string, tenant?: string) => ({
      id,
      runner: "chat",
      cwd: "/",
      status: "running" as const,
      created_at: "2026-01-01T00:00:00.000Z",
      last_seq: 0,
      pending_approvals: [],
      ...(tenant ? { tenant } : {}),
    });
    s.sessions.apply("vpd_x", info("ses_1", "acme"));
    const sent: Record<string, unknown>[] = [];
    const socket: LiveSocket = { bufferedAmount: 0, send: (t) => sent.push(JSON.parse(t)), close: () => {} };
    const scoped = { ...s.system, tenants: ["acme"] };
    const live = new LiveConnection(socket, scoped, s);
    await live.receive(JSON.stringify({ type: "subscribe", id: "d", topic: "daemons" }));
    await live.receive(JSON.stringify({ type: "subscribe", id: "i", topic: "inbox", tenant: "acme" }));
    await live.receive(
      JSON.stringify({
        type: "subscribe",
        id: "s",
        topic: "session",
        daemon_id: "vpd_x",
        session_id: "ses_1",
        after_seq: -3,
      }),
    );
    sent.length = 0;
    s.hub.events.emit("session", { daemon_id: "vpd_x", session: info("ses_2", "globex") });
    s.hub.events.emit("session", { daemon_id: "vpd_x", session: info("ses_1", "acme") });
    s.hub.events.emit("daemon", { daemon_id: "vpd_gone" });
    s.hub.events.emit("lagged", { daemon_id: "vpd_x", session_id: "ses_1", skipped_from_seq: 2, resume_from_seq: 5 });
    s.hub.events.emit("lagged", { daemon_id: "vpd_x", session_id: "ses_9", skipped_from_seq: 2, resume_from_seq: 5 });
    s.hub.events.emit("event", {
      daemon_id: "vpd_x",
      record: {
        session_id: "ses_9",
        seq: 1,
        at: "2026-01-01T00:00:00.000Z",
        event: { type: "status", status: "running", previous: null } as never,
      },
    });
    const item = (tenant: string | null) => ({ key: `k_${tenant}`, tenant }) as never;
    s.inbox.events.emit("item", item("globex"));
    s.inbox.events.emit("item", item(null));
    s.inbox.events.emit("item", item("acme"));
    expect(sent.map((m) => m.type)).toEqual(["session.updated", "daemon.updated", "session.lagged", "inbox.updated"]);
    expect(sent[1]).toMatchObject({ daemon: { daemon_id: "vpd_gone", removed: true } });
    live.close();
    live.close();
  });
});

describe("source registry validation", () => {
  it("names, kinds and stores", async () => {
    await using tc = await createTestConsole();
    const reg = tc.app.services.sources;
    const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpc-reg-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(path.join(project, "runs"), { recursive: true });
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "@acme/support-agent" }));
    expect((await reg.add({ kind: "evals", dir: path.join(project, "runs") })).source.name).toBe("support-agent");
    await expect(reg.add({ kind: "evals", dir: path.join(dir, "project", "package.json") })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(reg.add({ kind: "evals", dir: dir, name: "!!" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(reg.add({ kind: "receipts" } as never)).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(reg.add({ kind: "receipts", path: dir })).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(reg.add({ kind: "receipts", store: "postgres://x/y", anchor: "bad" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    expect(
      (await reg.add({ kind: "receipts", store: "postgres://ro@db/hitl", anchor: `sha256:${"a".repeat(64)}` })).source
        .name,
    ).toBe("hitl");
    await expect(reg.add({ kind: "hitl" } as never)).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(reg.add({ kind: "hitl_store" } as never)).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(reg.add({ kind: "hitl_store", path: path.join(dir, "missing.sqlite") })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(reg.add({ kind: "trajectories" } as never)).rejects.toMatchObject({ code: "console.invalid_request" });
    expect(() => reg.require("src_missing")).toThrow(/No such source/);
    const evals = reg.list("evals")[0]!;
    expect(() => reg.require(evals.id, "receipts")).toThrow(/No such source/);
    expect(await reg.hitl(evals.id)).toBeUndefined();
    await expect(reg.rotateSecret(evals.id)).rejects.toMatchObject({ code: "console.not_found" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
