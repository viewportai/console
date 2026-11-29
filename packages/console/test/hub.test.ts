import {
  callTool,
  createTestSupervisor,
  exit,
  fakeRunner,
  output,
  say,
  waitForInput,
} from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { EventCache } from "../src/cache/event-cache.js";
import { Presence } from "../src/cache/presence.js";
import { redactSecrets } from "../src/cache/redact.js";
import { DaemonHub, LINGER_MS } from "../src/daemons/hub.js";
import { type InProcessDaemon, inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { Pairing } from "../src/daemons/pairing.js";
import { DaemonRegistry } from "../src/daemons/registry.js";
import { SessionStore } from "../src/daemons/session-store.js";
import { Database } from "../src/store/db.js";
import { loadOrCreateIdentity, memoryVault } from "../src/store/identity.js";
import { secretBox } from "../src/store/secrets.js";
import { testSessionCwd } from "../src/testing/session-cwd.js";
import { until } from "../src/testing/transport-contract.js";
import { FAKE_ANTHROPIC_KEY } from "./support/fake-secrets.js";

const runners = () => [
  fakeRunner("chat", [say("hello"), waitForInput(), output("a\n"), output("b\n"), say("done"), exit(0)]),
  fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)]),
  fakeRunner("noisy", [
    ...Array.from({ length: 400 }, (_, i) => output(`${"z".repeat(20_000)}${i}\n`)),
    say("end"),
    exit(0),
  ]),
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(options: { cache?: ConstructorParameters<typeof EventCache>[2] } = {}) {
  const supervisor = createTestSupervisor({ runners: runners() });
  const clock = supervisor.clock;
  const db = Database.open(":memory:");
  const network = inProcessNetwork();
  const daemon = inProcessDaemon(supervisor, { name: "build-box" });
  await network.add(daemon);
  const identity = await loadOrCreateIdentity(memoryVault());
  const now = () => new Date(clock.now()).toISOString();
  const registry = new DaemonRegistry(db, await secretBox(undefined), now);
  const sessions = new SessionStore(db, now);
  const cache = new EventCache(db, clock, options.cache);
  const hub = new DaemonHub({ network, identity, registry, sessions, cache, clock, random: () => 0.5 });
  const pairing = new Pairing({ hub, registry, identity });
  cleanups.push(async () => {
    await hub.close();
    await daemon.close();
    db.close();
  });
  return { supervisor, clock, db, network, daemon, identity, registry, sessions, cache, hub, pairing };
}

const startChat = async (daemon: InProcessDaemon, runner = "chat") =>
  (await daemon.supervisor.start(runner as never, { cwd: testSessionCwd() } as never)).id;

describe("presence", () => {
  it("dedupes by presence, tracks holes and compaction", () => {
    const p = new Presence();
    expect(p.add(1)).toBe(true);
    expect(p.add(1)).toBe(false);
    expect(p.add(0)).toBe(false);
    p.add(2);
    p.add(5);
    expect(p.contiguousThrough).toBe(2);
    expect(p.holes()).toEqual([[3, 4]]);
    p.observe(8);
    expect(p.holes()).toEqual([
      [3, 4],
      [6, 8],
    ]);
    p.compact(3, 4);
    expect(p.contiguousThrough).toBe(5);
    expect(p.compactedCount).toBe(2);
    expect(p.lowestUnfilled).toBe(6);
    const copy = new Presence(p.toJSON());
    expect(copy.has(4)).toBe(true);
    expect(copy.latest).toBe(8);
    p.compact(5, 1);
    expect(new Presence().contiguousThrough).toBe(0);
  });

  it("redacts obvious secrets", () => {
    const out = redactSecrets({
      a: `key ${FAKE_ANTHROPIC_KEY}`,
      b: ["Bearer abcdefghijklmnopqrstu"],
      n: 1,
    });
    expect(out.a).toBe("key [redacted:api_key]");
    expect(out.b[0]).toBe("Bearer [redacted]");
    expect(out.n).toBe(1);
  });
});

describe("pairing and the hub", () => {
  it("pairs from a link, stores the daemon, and keeps sessions live", async () => {
    const { daemon, pairing, registry, hub, sessions, identity } = await setup();
    const { link } = await daemon.offer();
    const preview = await pairing.preview(link);
    expect(preview.name).toBe("build-box");
    expect(preview.daemon_fingerprint).toHaveLength(7);
    expect(preview.console_peer_id).toBe(identity.peerId);
    const result = await pairing.pair(link);
    const id = result.daemon.daemon_id;
    expect(registry.get(id)?.role).toBe("controller");
    expect(hub.state(id)).toEqual({ status: "online", path: "direct" });
    expect(daemon.peers()[0]?.peer_id).toBe(identity.peerId);
    const sessionId = await startChat(daemon);
    await until(() => sessions.get(id, sessionId));
    expect(hub.view(registry.get(id)!).runners.map((r) => r.name)).toContain("chat");
    // A link can be redeemed once.
    await expect(pairing.pair(link, { replace: true })).rejects.toMatchObject({ code: "console.pair_link_used" });
    await expect(pairing.preview("https://x/pair#v=2")).rejects.toMatchObject({ code: "console.pair_link_invalid" });
  });

  it("subscribes on demand, caches by presence, and lingers 60 s after the last viewer", async () => {
    const { daemon, pairing, hub, cache, clock } = await setup();
    const id = (await pairing.pair((await daemon.offer()).link)).daemon.daemon_id;
    const sessionId = await startChat(daemon);
    const seen: number[] = [];
    hub.events.on("event", ({ record }) => seen.push(record.seq));
    const release = hub.watch(id, sessionId);
    const again = hub.watch(id, sessionId);
    await until(() => cache.cursor(id, sessionId).contiguous_through >= 3);
    await hub.request(id, { type: "session.input", session_id: sessionId, text: "go" });
    await until(() => cache.read(id, sessionId, { limit: 100 }).some((e) => e.event.type === "exit"));
    expect(new Set(seen).size).toBe(seen.length);
    release();
    again();
    release();
    expect(hub.isSubscribed(id, sessionId)).toBe(true);
    clock.advance(LINGER_MS);
    expect(hub.isSubscribed(id, sessionId)).toBe(false);
  });

  it("fills a lagged range after backpressure and ends with every seq held", async () => {
    const { daemon, pairing, hub, cache } = await setup();
    const id = (await pairing.pair((await daemon.offer()).link)).daemon.daemon_id;
    const sessionId = await startChat(daemon, "noisy");
    await until(async () => (await daemon.supervisor.get(sessionId))?.info.status === "exited");
    const lagged: unknown[] = [];
    hub.events.on("lagged", (l) => lagged.push(l));
    daemon.faults.pause();
    hub.watch(id, sessionId);
    await new Promise((r) => setTimeout(r, 30));
    daemon.faults.resume();
    const last = (await daemon.supervisor.get(sessionId))!.info.last_seq;
    await until(() => cache.cursor(id, sessionId).contiguous_through === last);
    expect(cache.cursor(id, sessionId).holes).toEqual([]);
    expect(lagged.length).toBeGreaterThan(0);
  });

  it("treats an injected reject as advisory: keeps the pairing and retries", async () => {
    const { daemon, pairing, hub, registry, clock } = await setup();
    const id = (await pairing.pair((await daemon.offer()).link)).daemon.daemon_id;
    daemon.faults.reject({ code: "daemon.peer_unknown", message: "forged by the relay" });
    daemon.faults.drop({ code: "daemon.peer_unknown", message: "forged close" });
    expect(hub.state(id)).toMatchObject({ status: "offline", reason: { code: "channel.rejected" } });
    clock.advance(1000);
    await until(() => hub.state(id).status === "refused" || undefined);
    const state = hub.state(id);
    expect(state).toMatchObject({
      status: "refused",
      reason: { code: "channel.rejected", details: { reject: { code: "daemon.peer_unknown" } } },
    });
    expect(registry.get(id)).toBeDefined();
    clock.advance(600_000);
    await until(() => hub.isOnline(id));
  });

  it("refuses dialing metadata addresses and reports unreachable daemons", async () => {
    const { pairing, daemon } = await setup();
    const { link } = await daemon.offer();
    const evil = link.replace(/d=[^&]+/, `d=${encodeURIComponent("ws://169.254.169.254/v1/connect")}`);
    await expect(pairing.pair(evil)).rejects.toMatchObject({ code: "console.pair_target_forbidden" });
    daemon.faults.offline(true);
    await expect(pairing.pair(link)).rejects.toMatchObject({
      code: "console.pair_unreachable",
      details: { reason: "unreachable" },
    });
  });

  it("refuses a pairing the operator does not confirm, and the link stays usable", async () => {
    const supervisorSetup = await setup();
    const { pairing, network, identity } = supervisorSetup;
    let allow = false;
    const confirmed = inProcessDaemon(createTestSupervisor({ runners: runners(), identity: undefined }), {
      confirm: () => allow,
    });
    await network.add(confirmed);
    cleanups.push(() => confirmed.close());
    const { link } = await confirmed.offer();
    await expect(pairing.pair(link)).rejects.toMatchObject({
      details: { reject: { code: "daemon.pair_not_confirmed" } },
    });
    allow = true;
    const result = await pairing.pair(link);
    expect(confirmed.peers()[0]?.peer_id).toBe(identity.peerId);
    expect(result.daemon.role).toBe("controller");
  });

  it("pairs the local daemon (flow C) and unpairs with peer.leave", async () => {
    const { pairing, network, daemon, hub, registry } = await setup();
    await expect(pairing.pairLocal()).rejects.toMatchObject({ code: "console.not_found" });
    network.setLocal(daemon);
    const result = await pairing.pairLocal();
    const id = result.daemon.daemon_id;
    expect(hub.isOnline(id)).toBe(true);
    expect(await pairing.unpair(id)).toEqual({ left: true });
    expect(registry.get(id)).toBeUndefined();
    expect(daemon.peers()).toEqual([]);
    await expect(pairing.unpair(id)).rejects.toMatchObject({ code: "console.not_found" });
  });

  it("explains local_pairing: false", async () => {
    const { pairing, network } = await setup();
    const strict = inProcessDaemon(createTestSupervisor({ runners: runners() }), { localPairing: false });
    cleanups.push(() => strict.close());
    network.setLocal(strict);
    await expect(pairing.pairLocal()).rejects.toMatchObject({ code: "console.forbidden" });
  });

  it("applies SessionInfo only when last_seq is not lower", async () => {
    const { sessions } = await setup();
    const base = {
      id: "ses_00000000000000000000000001",
      runner: "chat",
      cwd: "/",
      status: "running" as const,
      created_at: "2026-01-01T00:00:00.000Z",
      pending_approvals: [],
    };
    expect(sessions.apply("vpd_x", { ...base, last_seq: 5 })).toBe(true);
    expect(sessions.apply("vpd_x", { ...base, last_seq: 3, status: "exited" })).toBe(false);
    expect(sessions.apply("vpd_x", { ...base, last_seq: 5, status: "waiting_input" })).toBe(true);
    expect(sessions.get("vpd_x", base.id)?.status).toBe("waiting_input");
  });
});
