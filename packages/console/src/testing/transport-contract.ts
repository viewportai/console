import type { Runner } from "@viewportai/daemon";
import { actionDigest, canonicalAction, type Push, type SessionInfo } from "@viewportai/daemon/protocol";
import { callTool, exit, fakeRunner, say, type TestSupervisor, waitForInput } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonRequestError, type DaemonTransport } from "../daemons/transport.js";
import { daemonIdOf } from "../pairing/keys.js";
import { fromBase64Url, fromUtf8 } from "../util/encoding.js";

/** What a transport implementation hands the contract suite: an open transport to a daemon over `supervisor`. */
export interface TransportHarness {
  transport: DaemonTransport;
  close(): Promise<void>;
}

export interface TransportHarnessOptions {
  supervisor: TestSupervisor;
  /** The peer role Console holds on that daemon. */
  role: "viewer" | "controller";
}

/** A runner that asks for `n` approvals at once, then reports a huge error (wire 3.6 and 3.7 cases). */
export function burstRunner(name: string, n: number): Runner {
  return {
    name,
    probe: async () => ({
      name,
      available: true,
      capabilities: { terminal: false, approvals: true, structured_events: true, resume: false, updated_input: false },
    }),
    start: async (_spec, io) => {
      let finish: (exit: { exitCode: number | null; signal: string | null }) => void = () => {};
      const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        finish = resolve;
      });
      io.setStatus("running");
      io.emit({ type: "error", error: { code: "runner.noisy", message: "e".repeat(60_000) } });
      void Promise.all(
        Array.from({ length: n }, (_, i) =>
          io.requestApproval({ tool_name: "Bash", args: { command: `echo ${i}` } }, { reason: "r".repeat(3000) }),
        ),
      ).then(() => finish({ exitCode: 0, signal: null }));
      return {
        input: async () => {},
        interrupt: async () => {},
        stop: async () => finish({ exitCode: null, signal: "SIGTERM" }),
        exited,
      };
    },
  };
}

/** A runner whose process runs in a PTY (`tty`) or over pipes, recorded as `SessionInfo.terminal` (wire 3.6). */
export function terminalRunner(name: string, tty: boolean): Runner {
  return {
    name,
    probe: async () => ({
      name,
      available: true,
      capabilities: { terminal: true, approvals: false, structured_events: false, resume: false, updated_input: false },
    }),
    start: async () => {
      let finish: (exit: { exitCode: number | null; signal: string | null }) => void = () => {};
      const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        finish = resolve;
      });
      return {
        terminal: tty,
        input: async () => {},
        interrupt: async () => {},
        stop: async () => finish({ exitCode: null, signal: "SIGTERM" }),
        exited,
      };
    },
  };
}

/** The runners every contract test can start. */
export const contractRunners = () => [
  burstRunner("burst", 10),
  terminalRunner("pty", true),
  terminalRunner("pipe", false),
  fakeRunner("chat", [say("hello"), waitForInput(), say("done"), exit(0)]),
  fakeRunner("gated", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)]),
  fakeRunner("big", [callTool("Write", { content: "x".repeat(20_000) }, { approval: true }), exit(0)]),
  fakeRunner("loud", [
    say("é".repeat(40_000)),
    callTool("Read", { path: "a" }, { result: "r".repeat(70_000) }),
    exit(0),
  ]),
];

/** Poll with real timers until `check` returns a value (not undefined), or fail after `ms`. */
export async function until<T>(check: () => T | undefined | Promise<T | undefined>, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * The `DaemonTransport` contract (DESIGN 3.2): every implementation (in-process today, the daemon's own client over
 * Direct, Relay later) must pass it unchanged. `make` builds a test supervisor's daemon and an open transport to it.
 */
export interface ContractOptions {
  /**
   * The daemon refuses every allow without a matching `action_digest`, small actions included (the daemon's round-2
   * rule). Default true; false only for a daemon dist from before that rule.
   */
  allowNeedsDigest?: boolean;
}

export function describeDaemonTransport(
  name: string,
  make: (options: TransportHarnessOptions) => Promise<TransportHarness>,
  createSupervisor: () => TestSupervisor,
  contract: ContractOptions = {},
): void {
  describe(`DaemonTransport contract: ${name}`, () => {
    const open: { harness: TransportHarness; supervisor: TestSupervisor }[] = [];
    afterEach(async () => {
      for (const { harness, supervisor } of open.splice(0)) {
        await harness.close().catch(() => {});
        await supervisor.close().catch(() => {});
      }
    });

    async function setup(role: "viewer" | "controller" = "controller") {
      const supervisor = createSupervisor();
      const harness = await make({ supervisor, role });
      open.push({ harness, supervisor });
      const pushes: Push[] = [];
      harness.transport.onPush((p) => pushes.push(p));
      return { supervisor, t: harness.transport, pushes, harness };
    }

    const start = (t: DaemonTransport, runner: string, extra: Record<string, unknown> = {}) =>
      t.request({ type: "session.start", runner, cwd: "/tmp", ...extra });

    const pendingOf = async (t: DaemonTransport, id: string) =>
      until(async () => {
        const { sessions } = await t.request({ type: "sessions.list", pending_approvals: true });
        return sessions.find((s) => s.id === id)?.pending_approvals[0];
      });

    it("is online and answers hello with the daemon's identity", async () => {
      const { supervisor, t } = await setup();
      expect(t.state).toMatchObject({ status: "online" });
      const hello = await t.request({ type: "hello", protocols: ["viewport.daemon/v1"] });
      expect(hello.protocol).toBe("viewport.daemon/v1");
      expect(hello.daemon.id).toBe(await daemonIdOf((await supervisor.identity()).publicKey));
      expect(hello.role).toBe("controller");
      expect(hello.runners.map((r) => r.name)).toEqual(expect.arrayContaining(["chat", "gated"]));
      expect(["home", "none"]).toContain(hello.child_isolation);
      const ping = await t.request({ type: "ping" });
      expect(ping.at).toMatch(/Z$/);
    });

    it("refuses an unknown protocol and unknown sessions with the daemon's codes", async () => {
      const { t } = await setup();
      await expect(t.request({ type: "hello", protocols: ["viewport.daemon/v9"] })).rejects.toMatchObject({
        code: "daemon.invalid_request",
      });
      const missing = "ses_0000000000000000000000ZZZZ";
      const error = await t.request({ type: "session.events", session_id: missing, after_seq: 0 }).catch((e) => e);
      expect(error).toBeInstanceOf(DaemonRequestError);
      expect(error.code).toBe("daemon.session_not_found");
    });

    it("starts sessions idempotently and pushes session.updated", async () => {
      const { t, pushes } = await setup();
      const a = await start(t, "chat", { idempotency_key: "k1", tenant: "acme" });
      const b = await start(t, "chat", { idempotency_key: "k1", tenant: "acme" });
      expect(b.session.id).toBe(a.session.id);
      await expect(start(t, "chat", { idempotency_key: "k1", tenant: "other" })).rejects.toMatchObject({
        code: "daemon.idempotency_conflict",
      });
      await until(() => pushes.some((p) => p.type === "session.updated" && p.session.id === a.session.id));
      expect(a.session.tenant).toBe("acme");
    });

    it("carries SessionInfo.terminal: true for a PTY session, false for a pipe session, absent for an agent", async () => {
      const { t } = await setup();
      const pty = await start(t, "pty");
      const pipe = await start(t, "pipe");
      const chat = await start(t, "chat");
      const info = async (id: string) =>
        until(async () => {
          const { sessions } = await t.request({ type: "sessions.list" });
          const found = sessions.find((s: SessionInfo) => s.id === id);
          return found && found.status !== "starting" ? found : undefined;
        });
      expect((await info(pty.session.id)).terminal).toBe(true);
      expect((await info(pipe.session.id)).terminal).toBe(false);
      expect((await info(chat.session.id)).terminal).toBeUndefined();
    });

    it("pages sessions.list newest first with more and before, and filters by tenant", async () => {
      const { t } = await setup();
      const ids: string[] = [];
      for (const tenant of ["a", "b", "a"]) ids.push((await start(t, "chat", { tenant })).session.id);
      const first = await t.request({ type: "sessions.list", limit: 2 });
      expect(first.sessions.map((s) => s.id)).toEqual([ids[2], ids[1]]);
      expect(first.more).toBe(true);
      const rest = await t.request({ type: "sessions.list", limit: 2, before: first.sessions[1]!.id });
      expect(rest.sessions.map((s) => s.id)).toEqual([ids[0]]);
      expect(rest.more).toBe(false);
      const tenantA = await t.request({ type: "sessions.list", tenant: "a" });
      expect(tenantA.sessions.map((s) => s.id).sort()).toEqual([ids[0], ids[2]].sort());
    });

    it("subscribes with the result first, replays from after_seq, then streams live with no gap", async () => {
      const { t, pushes } = await setup();
      const { session } = await start(t, "chat");
      const waiting = await until(async () => {
        const { sessions } = await t.request({ type: "sessions.list", status: ["waiting_input"] });
        return sessions.find((s) => s.id === session.id);
      });
      const sub = await t.request({ type: "session.subscribe", session_id: session.id, after_seq: 1 });
      expect(sub.session.id).toBe(session.id);
      expect(sub.earliest_seq).toBe(1);
      expect(sub.latest_seq).toBeGreaterThanOrEqual(waiting.last_seq);
      await t.request({ type: "session.input", session_id: session.id, text: "go on" });
      const events = await until(() => {
        const mine = pushes.filter((p) => p.type === "event" && p.session_id === session.id);
        const last = mine.at(-1);
        return last?.type === "event" && last.event.type === "status" && last.event.status === "exited"
          ? mine
          : undefined;
      });
      const seqs = events.map((p) => (p.type === "event" ? p.seq : 0));
      expect(seqs[0]).toBe(2);
      expect(seqs).toEqual(seqs.map((_, i) => i + 2));
      const page = await t.request({ type: "session.events", session_id: session.id, after_seq: 0, limit: 2 });
      expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
      expect(page.more).toBe(true);
      await t.request({ type: "session.unsubscribe", session_id: session.id });
    });

    it("answers approvals with compare and set, repeats, digests and conflicts", async () => {
      const { t } = await setup();
      const { session } = await start(t, "gated");
      const pending = await pendingOf(t, session.id);
      expect(pending.action).toEqual({ tool_name: "Bash", args: { command: "ls" }, call_id: expect.any(String) });
      expect(pending.action_digest).toBe(await actionDigest(pending.action));
      const wrong = `sha256:${"0".repeat(64)}`;
      await expect(
        t.request({
          type: "approval.respond",
          approval_id: pending.approval_id,
          decision: "allow",
          action_digest: wrong,
        }),
      ).rejects.toMatchObject({ code: "daemon.approval_action_mismatch" });
      // An allow without a digest is refused too, however small the action.
      if (contract.allowNeedsDigest !== false)
        await expect(
          t.request({ type: "approval.respond", approval_id: pending.approval_id, decision: "allow" }),
        ).rejects.toMatchObject({ code: "daemon.approval_action_mismatch" });
      const answer = {
        type: "approval.respond" as const,
        approval_id: pending.approval_id,
        decision: "allow" as const,
        actor: "console:dana",
        action_digest: pending.action_digest,
      };
      const first = await t.request(answer);
      expect(first.resolved_by).toMatch(/^peer:vpp_/);
      expect(await t.request(answer)).toEqual(first);
      const conflict = await t.request({ ...answer, decision: "deny" }).catch((e) => e);
      expect(conflict.code).toBe("daemon.approval_already_resolved");
      expect(conflict.details).toMatchObject({ decision: "allow" });
    });

    it("truncates large actions and serves them in full with approval.get", async () => {
      const { t } = await setup();
      const { session } = await start(t, "big");
      const pending = await pendingOf(t, session.id);
      expect(pending.args_truncated).toBe(true);
      expect(pending.action.args).toEqual({});
      const chunks: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const part = await t.request({ type: "approval.get", approval_id: pending.approval_id, offset });
        const bytes = fromBase64Url(part.chunk_b64);
        chunks.push(bytes);
        offset += bytes.byteLength;
        if (!part.more) {
          expect(offset).toBe(part.total_bytes);
          break;
        }
      }
      const text = fromUtf8(Uint8Array.from(chunks.flatMap((c) => [...c])));
      const action = JSON.parse(text);
      expect(canonicalAction(action)).toBe(text);
      expect(await actionDigest(action)).toBe(pending.action_digest);
      await expect(
        t.request({ type: "approval.respond", approval_id: pending.approval_id, decision: "allow" }),
      ).rejects.toMatchObject({ code: "daemon.approval_action_mismatch" });
      await expect(
        t.request({ type: "approval.get", approval_id: "apr_0000000000000000000000ZZZZ" }),
      ).rejects.toMatchObject({ code: "daemon.approval_not_found" });
    });

    it("truncates large message and tool_call events identically on push and in session.events", async () => {
      const { t, pushes } = await setup();
      const { session } = await start(t, "loud");
      await t.request({ type: "session.subscribe", session_id: session.id, after_seq: 0 });
      const pushed = await until(() => {
        const mine = pushes.filter((p) => p.type === "event" && p.session_id === session.id);
        // The terminal status is the last event of a session (wire 3.7): wait for it, so both views are complete.
        return mine.some((p) => p.type === "event" && p.event.type === "status" && p.event.status === "exited")
          ? mine
          : undefined;
      });
      const big = pushed.filter((p) => p.type === "event" && "truncated" in p.event);
      expect(big.length).toBeGreaterThanOrEqual(2);
      for (const p of big) {
        expect(new TextEncoder().encode(JSON.stringify(p)).byteLength).toBeLessThanOrEqual(48 * 1024);
        if (p.type !== "event") continue;
        const event = p.event as { type: string; truncated?: true; truncated_digests?: Record<string, string> };
        expect(event.truncated).toBe(true);
        expect(Object.values(event.truncated_digests ?? {})[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
      const message = big.find((p) => p.type === "event" && p.event.type === "message");
      expect(message?.type === "event" && message.event.type === "message" && message.event.content).toMatch(/^é+$/);
      const listed: unknown[] = [];
      let after = 0;
      for (;;) {
        const page = await t.request({ type: "session.events", session_id: session.id, after_seq: after });
        listed.push(...page.events);
        if (!page.more) break;
        after = page.events.at(-1)!.seq;
      }
      const strip = (p: Push) =>
        p.type === "event" ? { session_id: p.session_id, seq: p.seq, at: p.at, event: p.event } : p;
      expect(listed).toEqual(pushed.map(strip));
    });

    it("keeps SessionInfo a summary: 8 oldest approvals, a count, cut reasons, and a shortened large error", async () => {
      const { t, pushes } = await setup();
      const { session } = await start(t, "burst");
      const summary = await until(async () => {
        const { sessions } = await t.request({ type: "sessions.list", pending_approvals: true });
        const found = sessions.find((s) => s.id === session.id);
        return found && found.pending_approvals.length === 8 ? found : undefined;
      });
      expect(summary.pending_approvals_count).toBe(10);
      expect([...(summary.pending_approvals[0]!.reason ?? "")].length).toBe(1024);
      expect(new TextEncoder().encode(JSON.stringify(summary)).byteLength).toBeLessThanOrEqual(24 * 1024);
      await t.request({ type: "session.subscribe", session_id: session.id, after_seq: 0 });
      const error = await until(() =>
        pushes.find((p) => p.type === "event" && p.session_id === session.id && p.event.type === "error"),
      );
      if (error.type !== "event" || error.event.type !== "error") throw new Error("expected an error event");
      const shaped = error.event as {
        error: { message: string };
        truncated?: true;
        truncated_digests?: Record<string, string>;
      };
      expect([...shaped.error.message].length).toBeLessThanOrEqual(1024);
      expect(shaped.truncated).toBe(true);
      expect(Object.keys(shaped.truncated_digests ?? {})).toContain("error.message");
    });

    it("drops oversized attributes from SessionInfo with attributes_truncated (wire 3.6)", async () => {
      const { supervisor, t } = await setup();
      const session = await supervisor.start(
        "chat" as never,
        {
          cwd: "/tmp",
          attributes: { notes: "n".repeat(30_000) },
        } as never,
      );
      const listed = await until(async () =>
        (await t.request({ type: "sessions.list" })).sessions.find((s) => s.id === session.id),
      );
      expect(listed.attributes).toBeUndefined();
      expect((listed as { attributes_truncated?: true }).attributes_truncated).toBe(true);
    });

    it("answers 40 pipelined requests (the daemon caps 32 in flight and stops reading, never drops)", async () => {
      const { t } = await setup();
      const results = await Promise.all(Array.from({ length: 40 }, () => t.request({ type: "ping" })));
      expect(results).toHaveLength(40);
    });

    it("enforces the peer role: a viewer cannot control", async () => {
      const { t } = await setup("viewer");
      const hello = await t.request({ type: "hello", protocols: ["viewport.daemon/v1"] });
      expect(hello.role).toBe("viewer");
      await expect(start(t, "chat")).rejects.toMatchObject({ code: "daemon.forbidden" });
      await expect(t.request({ type: "sessions.list" })).resolves.toMatchObject({ more: false });
    });

    it("controls sessions: input, interrupt, stop", async () => {
      const { t } = await setup();
      const { session } = await start(t, "chat");
      await until(async () => {
        const { sessions } = await t.request({ type: "sessions.list", status: ["waiting_input"] });
        return sessions.some((s) => s.id === session.id);
      });
      await t.request({ type: "session.interrupt", session_id: session.id });
      const stopped = await t.request({ type: "session.stop", session_id: session.id, grace_ms: 0 });
      expect(["stopped", "exited"]).toContain((stopped.session as SessionInfo).status);
      await expect(t.request({ type: "session.input", session_id: session.id, text: "late" })).rejects.toMatchObject({
        code: "daemon.session_ended",
      });
    });

    it("peer.leave answers {}, then the channel closes", async () => {
      const { t } = await setup();
      await expect(t.request({ type: "peer.leave" })).resolves.toEqual({});
      await until(() => t.state.status !== "online");
    });

    it("close() takes the transport offline and later requests fail without a result", async () => {
      const { t } = await setup();
      const states: string[] = [];
      t.onState((s) => states.push(s.status));
      await t.close();
      expect(t.state.status).toBe("offline");
      expect(states).toContain("offline");
      await expect(t.request({ type: "ping" })).rejects.toMatchObject({ code: "console.daemon_offline" });
    });
  });
}
