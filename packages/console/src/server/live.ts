import type { EventRecord } from "@viewportai/daemon/protocol";
import type { Auth } from "../auth/auth.js";
import { canSeeTenant, type Principal } from "../auth/principal.js";
import type { EventCache } from "../cache/event-cache.js";
import type { Clock, ClockTimer } from "../clock.js";
import type { DaemonHub } from "../daemons/hub.js";
import type { DaemonRegistry } from "../daemons/registry.js";
import type { SessionStore } from "../daemons/session-store.js";
import type { ErrorBody } from "../errors.js";
import type { Inbox } from "../inbox/inbox.js";
import { utf8Length } from "../util/encoding.js";

/** What a live socket needs from the transport (a `ws` socket, or a fake in tests). */
export interface LiveSocket {
  send(text: string): void;
  /** Bytes the socket holds but has not written. */
  readonly bufferedAmount: number;
  close(code: number, reason: string): void;
}

/** Per-socket backpressure, mirroring wire 3.5 (DESIGN 5.2). */
export const LIVE_LIMITS = {
  stopOutputAbove: 4 * 1024 * 1024,
  resumeBelow: 1024 * 1024,
  closeAbove: 16 * 1024 * 1024,
  coalesceMs: 16,
};

/** How often a live socket re-checks its principal. */
export const RECHECK_MS = 30_000;

export interface LiveDeps {
  /** Re-checks the principal; absent in unit tests that drive a socket by hand. */
  auth?: Auth;
  hub: DaemonHub;
  cache: EventCache;
  sessions: SessionStore;
  registry: DaemonRegistry;
  inbox: Inbox;
  clock: Clock;
}

type Subscribe =
  | { type: "subscribe"; id: string; topic: "session"; daemon_id: string; session_id: string; after_seq?: number }
  | { type: "subscribe"; id: string; topic: "inbox"; tenant?: string }
  | { type: "subscribe"; id: string; topic: "daemons" };

interface SessionSub {
  topic: "session";
  daemon_id: string;
  session_id: string;
  release: () => void;
}
type Sub = SessionSub | { topic: "inbox"; tenant?: string } | { topic: "daemons" };

/**
 * One browser WebSocket (`/api/v1/live`): topic subscriptions with the wire's shapes, tenant and role checks per
 * subscription, output coalesced per 16 ms, and per-socket backpressure (above 4 MiB queued, stop `output` and
 * send `session.lagged` on resume; above 16 MiB, close).
 */
export class LiveConnection {
  readonly #subs = new Map<string, Sub>();
  readonly #detach: (() => void)[] = [];
  #pending: string[] = [];
  #pendingBytes = 0;
  #flush: ClockTimer | undefined;
  #holding = false;
  readonly #skipped = new Map<string, { daemon_id: string; session_id: string; from: number; last: number }>();
  #closed = false;

  #principal: Principal;
  #recheck: ClockTimer | undefined;

  constructor(
    private readonly socket: LiveSocket,
    principal: Principal,
    private readonly deps: LiveDeps,
  ) {
    this.#principal = principal;
    if (deps.auth) {
      const auth = deps.auth;
      this.#detach.push(auth.changes.on("changed", () => void this.#refresh()));
      this.#armRecheck();
    }
    this.#detach.push(
      deps.hub.events.on("event", ({ daemon_id, record }) => this.#onEvent(daemon_id, record)),
      deps.hub.events.on("session", ({ daemon_id, session }) => {
        if (!canSeeTenant(this.#principal, session.tenant)) return;
        for (const sub of this.#subs.values()) {
          if (
            sub.topic === "daemons" ||
            (sub.topic === "session" && sub.daemon_id === daemon_id && sub.session_id === session.id)
          ) {
            this.#send({ type: "session.updated", daemon_id, session });
            return;
          }
        }
      }),
      deps.hub.events.on("lagged", (lag) => {
        if (this.#watching(lag.daemon_id, lag.session_id)) this.#send({ type: "session.lagged", ...lag });
      }),
      deps.hub.events.on("daemon", ({ daemon_id }) => {
        if (![...this.#subs.values()].some((s) => s.topic === "daemons")) return;
        const record = deps.registry.get(daemon_id);
        this.#send({ type: "daemon.updated", daemon: record ? deps.hub.view(record) : { daemon_id, removed: true } });
      }),
      deps.inbox.events.on("item", (item) => {
        if (!canSeeTenant(this.#principal, item.tenant)) return;
        for (const sub of this.#subs.values())
          if (sub.topic === "inbox" && (sub.tenant === undefined || sub.tenant === item.tenant)) {
            this.#send({ type: "inbox.updated", item });
            return;
          }
      }),
    );
  }

  /** Re-check the principal every 30 s: a revoked token or a removed user loses its stream (review M2). */
  #armRecheck(): void {
    this.#recheck = this.deps.clock.setTimeout(() => {
      void this.#refresh().finally(() => {
        if (!this.#closed) this.#armRecheck();
      });
    }, RECHECK_MS);
  }

  async #refresh(): Promise<void> {
    if (this.#closed || !this.deps.auth) return;
    const fresh = await this.deps.auth.refresh(this.#principal);
    if (!fresh || !fresh.scopes.has("read")) {
      this.close(4001, "console.unauthorized");
      return;
    }
    this.#principal = fresh;
    // A narrowed tenant scope drops session streams the principal may no longer see.
    for (const [id, sub] of this.#subs) {
      if (sub.topic !== "session") continue;
      const session = this.deps.sessions.get(sub.daemon_id, sub.session_id);
      if (!session || !canSeeTenant(fresh, session.tenant)) {
        sub.release();
        this.#subs.delete(id);
      }
    }
  }

  #watching(daemonId: string, sessionId: string): boolean {
    for (const sub of this.#subs.values())
      if (sub.topic === "session" && sub.daemon_id === daemonId && sub.session_id === sessionId) return true;
    return false;
  }

  /** Handle one text message from the browser. */
  async receive(text: string): Promise<void> {
    let message: { type?: unknown; id?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return this.#error(undefined, { code: "console.invalid_request", message: "Not JSON." });
    }
    const id = typeof message.id === "string" && message.id.length <= 64 ? message.id : undefined;
    if (message.type === "unsubscribe" && id) {
      const sub = this.#subs.get(id);
      if (sub?.topic === "session") sub.release();
      this.#subs.delete(id);
      return this.#send({ type: "result", id, ok: true, data: {} });
    }
    if (message.type !== "subscribe" || !id)
      return this.#error(id, {
        code: "console.invalid_request",
        message: "Expected subscribe or unsubscribe with an id.",
      });
    if (this.#subs.has(id))
      return this.#error(id, { code: "console.conflict", message: "That subscription id is in use." });
    const sub = message as Subscribe;
    if (sub.topic === "inbox") {
      this.#subs.set(id, { topic: "inbox", ...(typeof sub.tenant === "string" ? { tenant: sub.tenant } : {}) });
      return this.#send({
        type: "result",
        id,
        ok: true,
        data: {
          items: this.deps.inbox.list(this.#principal, {
            status: "pending",
            ...(sub.tenant ? { tenant: sub.tenant } : {}),
          }),
        },
      });
    }
    if (sub.topic === "daemons") {
      this.#subs.set(id, { topic: "daemons" });
      return this.#send({
        type: "result",
        id,
        ok: true,
        data: { daemons: this.deps.registry.list().map((r) => this.deps.hub.view(r)) },
      });
    }
    if (sub.topic === "session" && typeof sub.daemon_id === "string" && typeof sub.session_id === "string") {
      const session = this.deps.sessions.get(sub.daemon_id, sub.session_id);
      if (!session || !canSeeTenant(this.#principal, session.tenant))
        return this.#error(id, { code: "console.not_found", message: "No such session." });
      const afterSeq = typeof sub.after_seq === "number" && sub.after_seq >= 0 ? sub.after_seq : 0;
      const release = this.deps.hub.watch(sub.daemon_id, sub.session_id);
      this.#subs.set(id, { topic: "session", daemon_id: sub.daemon_id, session_id: sub.session_id, release });
      const cursor = this.deps.cache.cursor(sub.daemon_id, sub.session_id);
      this.#send({
        type: "result",
        id,
        ok: true,
        data: {
          session,
          latest_seq: cursor.latest_seq,
          contiguous_through: cursor.contiguous_through,
          holes: cursor.holes,
          compacted: cursor.compacted,
        },
      });
      // Replay what the cache holds after `after_seq`; the client dedupes by presence like the server.
      let after = afterSeq;
      for (;;) {
        const page = this.deps.cache.read(sub.daemon_id, sub.session_id, { afterSeq: after, limit: 500 });
        for (const record of page) this.#onEvent(sub.daemon_id, record);
        if (page.length < 500) break;
        after = page.at(-1)!.seq;
      }
      return;
    }
    return this.#error(id, { code: "console.invalid_request", message: "Unknown topic." });
  }

  #error(id: string | undefined, error: ErrorBody): void {
    this.#send({ type: "result", ...(id ? { id } : {}), ok: false, error });
  }

  #onEvent(daemonId: string, record: EventRecord): void {
    if (!this.#watching(daemonId, record.session_id)) return;
    const text = JSON.stringify({ type: "event", daemon_id: daemonId, ...record });
    if (record.event.type !== "output") {
      this.#flushNow();
      this.#write(text);
      return;
    }
    if (this.#holding) {
      const key = `${daemonId}\u0000${record.session_id}`;
      const skipped = this.#skipped.get(key);
      if (skipped) skipped.last = record.seq;
      else
        this.#skipped.set(key, {
          daemon_id: daemonId,
          session_id: record.session_id,
          from: record.seq,
          last: record.seq,
        });
      return;
    }
    this.#pending.push(text);
    this.#pendingBytes += utf8Length(text);
    this.#checkPressure();
    this.#flush ??= this.deps.clock.setTimeout(() => {
      this.#flush = undefined;
      this.#flushNow();
    }, LIVE_LIMITS.coalesceMs);
  }

  #flushNow(): void {
    if (this.#flush) {
      this.deps.clock.clearTimeout(this.#flush);
      this.#flush = undefined;
    }
    const batch = this.#pending;
    this.#pending = [];
    this.#pendingBytes = 0;
    for (const text of batch) this.#write(text);
  }

  #send(message: Record<string, unknown>): void {
    this.#flushNow();
    this.#write(JSON.stringify(message));
  }

  #write(text: string): void {
    if (this.#closed) return;
    this.socket.send(text);
    this.#checkPressure();
  }

  #queued(): number {
    return this.socket.bufferedAmount + this.#pendingBytes;
  }

  #checkPressure(): void {
    const queued = this.#queued();
    if (queued > LIVE_LIMITS.closeAbove) {
      this.close(4013, "console.slow_consumer");
      return;
    }
    if (queued > LIVE_LIMITS.stopOutputAbove) this.#holding = true;
  }

  /** Called when the socket drains (or periodically): resume output under 1 MiB and report what was skipped. */
  drained(): void {
    if (!this.#holding || this.#queued() >= LIVE_LIMITS.resumeBelow) return;
    this.#holding = false;
    for (const s of this.#skipped.values())
      this.#write(
        JSON.stringify({
          type: "session.lagged",
          daemon_id: s.daemon_id,
          session_id: s.session_id,
          skipped_from_seq: s.from,
          resume_from_seq: s.last + 1,
        }),
      );
    this.#skipped.clear();
  }

  close(code = 1000, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#flush) this.deps.clock.clearTimeout(this.#flush);
    if (this.#recheck) this.deps.clock.clearTimeout(this.#recheck);
    for (const detach of this.#detach) detach();
    for (const sub of this.#subs.values()) if (sub.topic === "session") sub.release();
    this.#subs.clear();
    this.socket.close(code, reason);
  }
}
