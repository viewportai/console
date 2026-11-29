import {
  type Action,
  actionDigest,
  canonicalAction,
  type EventRecord,
  type Push,
  type RequestType,
  type ResultDataOf,
  type RunnerInfo,
  type SessionInfo,
} from "@viewportai/daemon/protocol";
import type { EventCache } from "../cache/event-cache.js";
import { backoff, type Clock, type ClockTimer, isoNow } from "../clock.js";
import { ConsoleError } from "../errors.js";
import type { ConsoleIdentity } from "../store/identity.js";
import { Emitter } from "../util/emitter.js";
import { fromBase64Url, fromUtf8 } from "../util/encoding.js";
import type { DaemonRecord, DaemonRegistry } from "./registry.js";
import type { SessionStore } from "./session-store.js";
import {
  type ConnectionState,
  type DaemonNetwork,
  DaemonRequestError,
  type DaemonTransport,
  type RequestBody,
  type RequestOptions,
  TransportError,
} from "./transport.js";

/** How long a session stays subscribed after its last viewer leaves (DESIGN 5.1). */
export const LINGER_MS = 60_000;
/** A request with no result after this long means the channel is dead (DESIGN 4.6). */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Requests Console keeps in flight per daemon connection (the daemon's cap is 32, wire 3.3). */
export const MAX_IN_FLIGHT = 8;
/** Answers and control get their own lane, so no read can starve them; 8 + 4 stays well under the daemon's 32. */
export const MAX_PRIORITY_IN_FLIGHT = 4;
const PRIORITY_REQUESTS = new Set<RequestType>([
  "approval.respond",
  "session.start",
  "session.input",
  "session.resize",
  "session.interrupt",
  "session.stop",
  "peer.leave",
  "hello",
  "ping",
]);
/** How often traffic from a daemon refreshes its stored `last_seen_at`. */
export const SEEN_SAVE_MS = 60_000;
/** The largest full action Console fetches with `approval.get`, and the most chunks it asks for. */
export const MAX_APPROVAL_BYTES = 8 * 1024 * 1024;
export const MAX_APPROVAL_CHUNKS = 512;
/** Per-daemon cap on cached sessions (DESIGN 3.3). */
export const MAX_SESSIONS_PER_DAEMON = 10_000;

export interface HubEvents extends Record<string, unknown> {
  /** A session was created or changed (applied to the store). */
  session: { daemon_id: string; session: SessionInfo };
  /** A fresh event, redacted and deduped by presence. */
  event: { daemon_id: string; record: EventRecord };
  /** Console's own view lagged: the range is being refetched (forwarded to browsers as `session.lagged`). */
  lagged: { daemon_id: string; session_id: string; skipped_from_seq: number; resume_from_seq: number };
  /** A daemon's connection state, record or runners changed. */
  daemon: { daemon_id: string };
  /** After (re)connect: every session with open approvals, so the inbox can reconcile (DESIGN 5.1 step 1). */
  pending: { daemon_id: string; sessions: SessionInfo[] };
}

/** One paired daemon's live connection (DESIGN 3.2 `DaemonConnection`). */
class DaemonConnection {
  transport: DaemonTransport;
  runners: RunnerInfo[] = [];
  /** Daemon clock minus Console clock, from `ping` (DESIGN 4.6). */
  skewMs = 0;
  attempt = 0;
  timer: ClockTimer | undefined;
  closed = false;
  readonly watchers = new Map<string, number>();
  readonly lingers = new Map<string, ClockTimer>();
  readonly subscribed = new Set<string>();
  readonly filling = new Set<string>();
  detach: (() => void)[] = [];
  /** Requests in flight and those waiting for a slot: the daemon stops reading at 32 per connection (wire 3.3). */
  inFlight = 0;
  readonly waiting: (() => void)[] = [];
  /** The priority lane: answers and control never wait behind reads. */
  priorityInFlight = 0;
  /** When `last_seen_at` was last written for this connection (epoch ms). */
  seenSavedAt = 0;
  readonly priorityWaiting: (() => void)[] = [];

  constructor(
    readonly daemonId: string,
    transport: DaemonTransport,
  ) {
    this.transport = transport;
  }

  get state(): ConnectionState {
    return this.transport.state;
  }
}

export interface DaemonHubOptions {
  network: DaemonNetwork;
  identity: ConsoleIdentity;
  registry: DaemonRegistry;
  sessions: SessionStore;
  cache: EventCache;
  clock: Clock;
  random?: () => number;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
  /**
   * The current Direct URL of the daemon on this machine, from its `daemon.json`, when it is the daemon `daemonId`
   * (DESIGN 4.6). Read again on every failed dial, so a local daemon restarted on another port is found again.
   */
  localDirect?: (daemonId: string) => string | undefined;
  /** Every `hello` a paired daemon answers, on each (re)connect: Console checks the local daemon's isolation. */
  onHello?: (daemonId: string, hello: ResultDataOf<"hello">) => void;
}

/**
 * `DaemonHub` (DESIGN 3.2, 5.1): one connection per paired daemon, reconnect with full-jitter backoff, the session
 * table kept live by `session.updated`, the inbox rebuilt on every connect, and event streams subscribed on demand
 * with a 60 s linger, cached by presence with lag and hole filling.
 */
export class DaemonHub {
  readonly events = new Emitter<HubEvents>();
  readonly #connections = new Map<string, DaemonConnection>();
  #closed = false;

  constructor(private readonly o: DaemonHubOptions) {}

  get network(): DaemonNetwork {
    return this.o.network;
  }

  /** Connect to every paired daemon (on start). */
  async start(): Promise<void> {
    await Promise.all(this.o.registry.list().map((record) => this.#ensure(record.daemon_id)));
  }

  state(daemonId: string): ConnectionState {
    return this.#connections.get(daemonId)?.state ?? { status: "offline" };
  }

  runners(daemonId: string): RunnerInfo[] {
    return this.#connections.get(daemonId)?.runners ?? [];
  }

  skew(daemonId: string): number {
    return this.#connections.get(daemonId)?.skewMs ?? 0;
  }

  isOnline(daemonId: string): boolean {
    return this.state(daemonId).status === "online";
  }

  /** Keep a transport that pairing already opened (DESIGN 4.2 step 6). */
  async adopt(daemonId: string, transport: DaemonTransport): Promise<void> {
    await this.#drop(daemonId);
    const connection = new DaemonConnection(daemonId, transport);
    this.#connections.set(daemonId, connection);
    this.#wire(connection);
    if (transport.state.status === "online") await this.#online(connection);
    else this.#schedule(connection, 0);
  }

  async #ensure(daemonId: string): Promise<void> {
    if (this.#connections.has(daemonId) || this.#closed) return;
    const target = await this.o.registry.target(daemonId);
    if (!target) return;
    const connection = new DaemonConnection(daemonId, this.o.network.connect(target, this.o.identity));
    this.#connections.set(daemonId, connection);
    this.#wire(connection);
    await this.#connect(connection);
  }

  #wire(connection: DaemonConnection): void {
    const { transport } = connection;
    connection.detach.push(
      transport.onPush((push) => void this.#onPush(connection, push)),
      transport.onState((state) => {
        this.events.emit("daemon", { daemon_id: connection.daemonId });
        if ((state.status === "offline" || state.status === "refused") && !connection.closed) {
          connection.subscribed.clear();
          this.#schedule(connection);
        }
      }),
    );
  }

  async #connect(connection: DaemonConnection): Promise<void> {
    if (connection.closed) return;
    try {
      await connection.transport.open();
    } catch {
      this.events.emit("daemon", { daemon_id: connection.daemonId });
      this.#schedule(connection, this.#retarget(connection.daemonId) ? 0 : undefined);
      return;
    }
    await this.#online(connection);
  }

  /**
   * The local daemon moved (restarted on another Direct port): store its new address so the next dial uses it.
   * Returns whether it changed.
   */
  #retarget(daemonId: string): boolean {
    const url = this.o.localDirect?.(daemonId);
    const record = this.o.registry.get(daemonId);
    if (!url || !record || record.direct_url === url) return false;
    this.o.registry.update(daemonId, { direct_url: url });
    this.o.logger?.warn("the local daemon moved; dialing its new address", { daemon_id: daemonId, direct_url: url });
    return true;
  }

  /** Reconnect with full jitter, 1 s to 60 s; up to 10 minutes after a claimed `daemon.peer_unknown` (DESIGN 4.6). */
  #schedule(connection: DaemonConnection, fixedMs?: number): void {
    if (connection.closed || this.#closed || connection.timer) return;
    const state = connection.state;
    const claimed =
      state.status === "refused" ? (state.reason.details?.reject as { code?: string } | undefined)?.code : undefined;
    const capMs = claimed === "daemon.peer_unknown" ? 600_000 : 60_000;
    const delay =
      fixedMs ?? backoff(connection.attempt++, { baseMs: 1000, capMs, random: this.o.random ?? Math.random });
    connection.timer = this.o.clock.setTimeout(() => {
      connection.timer = undefined;
      void this.#connect(connection);
    }, delay);
  }

  /** After the channel is up: hello, the session list, the pending rebuild, resubscriptions and hole fills. */
  async #online(connection: DaemonConnection): Promise<void> {
    const { daemonId, transport } = connection;
    try {
      const hello = await this.#send(connection, { type: "hello", protocols: ["viewport.daemon/v1"] });
      connection.runners = hello.runners;
      connection.attempt = 0;
      this.o.onHello?.(daemonId, hello);
      const sentAt = this.o.clock.now();
      const ping = await this.#send(connection, { type: "ping" });
      connection.skewMs = Date.parse(ping.at) - Math.round((sentAt + this.o.clock.now()) / 2);
      this.o.registry.update(daemonId, {
        protocol: hello.protocol,
        version: hello.daemon.version,
        child_isolation: hello.child_isolation,
        last_seen_at: isoNow(this.o.clock),
        last_target:
          transport.state.status === "online" && transport.state.path !== "local" ? transport.state.path : null,
      });
      this.events.emit("daemon", { daemon_id: daemonId });
      await this.#refreshSessions(connection);
      const pending = await this.#pageSessions(connection, { pending_approvals: true });
      this.events.emit("pending", { daemon_id: daemonId, sessions: pending });
      for (const sessionId of connection.watchers.keys()) await this.#subscribe(connection, sessionId);
    } catch (error) {
      this.o.logger?.warn("daemon session refresh failed", { daemon_id: daemonId, error: String(error) });
    }
  }

  async #pageSessions(connection: DaemonConnection, filter: { pending_approvals?: true }): Promise<SessionInfo[]> {
    const all: SessionInfo[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.#send(connection, {
        type: "sessions.list",
        limit: 500,
        ...filter,
        ...(before ? { before } : {}),
      });
      for (const raw of page.sessions) all.push(this.applySession(connection.daemonId, raw));
      if (!page.more || page.sessions.length === 0) return all;
      before = page.sessions.at(-1)!.id;
    }
  }

  async #refreshSessions(connection: DaemonConnection): Promise<void> {
    await this.#pageSessions(connection, {});
  }

  /**
   * The one way a `SessionInfo` is stored: redact (DESIGN 3.3), then apply and announce. Returns the
   * redacted copy, which is also what HTTP responses carry.
   */
  applySession(daemonId: string, raw: SessionInfo): SessionInfo {
    const info = this.o.cache.redactSession(daemonId, raw);
    if (!this.o.sessions.has(daemonId, info.id) && this.o.sessions.count(daemonId) >= MAX_SESSIONS_PER_DAEMON) {
      this.o.logger?.warn("session quota reached; not caching more sessions for this daemon", { daemon_id: daemonId });
      return info;
    }
    if (this.o.sessions.apply(daemonId, info)) {
      this.o.cache.observe(daemonId, info.id, info.last_seq);
      this.events.emit("session", { daemon_id: daemonId, session: info });
    }
    return info;
  }

  /**
   * Any traffic from a daemon is proof it is there: record it as `last_seen_at`, at most once a minute, so an offline
   * daemon shows when it was really last heard from (DESIGN 4.6).
   */
  #seen(connection: DaemonConnection): void {
    const now = this.o.clock.now();
    if (now - connection.seenSavedAt < SEEN_SAVE_MS) return;
    connection.seenSavedAt = now;
    if (this.o.registry.get(connection.daemonId))
      this.o.registry.update(connection.daemonId, { last_seen_at: isoNow(this.o.clock) });
  }

  async #onPush(connection: DaemonConnection, push: Push): Promise<void> {
    const daemonId = connection.daemonId;
    this.#seen(connection);
    switch (push.type) {
      case "session.updated":
        this.applySession(daemonId, push.session);
        return;
      case "event": {
        const { type: _t, ...record } = push;
        for (const fresh of this.o.cache.ingest(daemonId, [record]))
          this.events.emit("event", { daemon_id: daemonId, record: fresh });
        return;
      }
      case "session.lagged": {
        // wire 3.5: output in [skipped_from, resume_from) was skipped; non-output events kept coming. Fill by presence.
        this.o.cache.observe(daemonId, push.session_id, push.resume_from_seq - 1);
        this.events.emit("lagged", {
          daemon_id: daemonId,
          session_id: push.session_id,
          skipped_from_seq: push.skipped_from_seq,
          resume_from_seq: push.resume_from_seq,
        });
        await this.#fillHoles(connection, push.session_id);
        return;
      }
      case "bye":
        // Advisory; the channel's close drives reconnect.
        return;
    }
  }

  // ---- on-demand subscriptions (DESIGN 5.1 step 3) -------------------------------------------------------

  /** A viewer opened a session. Returns the release function. Console stays one subscriber per session. */
  watch(daemonId: string, sessionId: string): () => void {
    const connection = this.#connections.get(daemonId);
    if (!connection) return () => {};
    const linger = connection.lingers.get(sessionId);
    if (linger) {
      this.o.clock.clearTimeout(linger);
      connection.lingers.delete(sessionId);
    }
    const count = (connection.watchers.get(sessionId) ?? 0) + 1;
    connection.watchers.set(sessionId, count);
    if (count === 1 && !connection.subscribed.has(sessionId) && connection.state.status === "online") {
      void this.#subscribe(connection, sessionId).catch(() => {});
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (connection.watchers.get(sessionId) ?? 1) - 1;
      if (left > 0) {
        connection.watchers.set(sessionId, left);
        return;
      }
      connection.watchers.delete(sessionId);
      connection.lingers.set(
        sessionId,
        this.o.clock.setTimeout(() => {
          connection.lingers.delete(sessionId);
          if (connection.watchers.has(sessionId)) return;
          connection.subscribed.delete(sessionId);
          if (connection.state.status === "online")
            void this.#send(connection, { type: "session.unsubscribe", session_id: sessionId }).catch(() => {});
        }, LINGER_MS),
      );
    };
  }

  isSubscribed(daemonId: string, sessionId: string): boolean {
    return this.#connections.get(daemonId)?.subscribed.has(sessionId) ?? false;
  }

  async #subscribe(connection: DaemonConnection, sessionId: string): Promise<void> {
    const daemonId = connection.daemonId;
    const afterSeq = this.o.cache.presence(daemonId, sessionId).contiguousThrough;
    connection.subscribed.add(sessionId);
    const result = await this.#send(connection, {
      type: "session.subscribe",
      session_id: sessionId,
      after_seq: afterSeq,
    });
    this.applySession(daemonId, result.session);
    this.o.cache.observe(daemonId, sessionId, result.latest_seq);
    // wire 3.5: earliest_seq > after_seq + 1 means the daemon compacted the gap; record it, never fetch it.
    if (result.earliest_seq > afterSeq + 1)
      this.o.cache.compact(daemonId, sessionId, afterSeq + 1, result.earliest_seq - 1);
    await this.#fillHoles(connection, sessionId);
  }

  /** Fetch every hole with `session.events`, paging while `more`; presence drops what is already held. */
  async #fillHoles(connection: DaemonConnection, sessionId: string): Promise<void> {
    const key = sessionId;
    if (connection.filling.has(key)) return;
    connection.filling.add(key);
    try {
      const daemonId = connection.daemonId;
      for (const [from, to] of this.o.cache.presence(daemonId, sessionId).holes()) {
        let after = from - 1;
        while (after < to) {
          const page = await this.#send(connection, {
            type: "session.events",
            session_id: sessionId,
            after_seq: after,
            limit: Math.min(5000, Math.max(1, to - after)),
          });
          if (page.earliest_seq > after + 1) {
            this.o.cache.compact(daemonId, sessionId, after + 1, page.earliest_seq - 1);
          }
          const inRange = page.events.filter((e) => e.seq <= to);
          for (const fresh of this.o.cache.ingest(daemonId, inRange))
            this.events.emit("event", { daemon_id: daemonId, record: fresh });
          const last = page.events.at(-1)?.seq;
          if (last === undefined || !page.more) break;
          after = last;
        }
      }
    } finally {
      connection.filling.delete(key);
    }
  }

  /**
   * Every request to a daemon goes through here: at most `MAX_IN_FLIGHT` at once per connection, the rest queue in
   * order. The daemon caps a connection at 32 requests in flight and stops reading beyond it, so Console stays well
   * under that and one busy view (a long gap fill) cannot starve an answer.
   */
  async #send<T extends RequestType>(
    connection: DaemonConnection,
    body: RequestBody<T>,
    options?: RequestOptions,
  ): Promise<ResultDataOf<T>> {
    const priority = PRIORITY_REQUESTS.has(body.type);
    if (priority) {
      if (connection.priorityInFlight >= MAX_PRIORITY_IN_FLIGHT)
        await new Promise<void>((resolve) => connection.priorityWaiting.push(resolve));
      connection.priorityInFlight++;
    } else {
      if (connection.inFlight >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => connection.waiting.push(resolve));
      connection.inFlight++;
    }
    let timer: ClockTimer | undefined;
    try {
      // A channel can die without telling us (a relay that lost the daemon): a request with no result in
      // REQUEST_TIMEOUT_MS closes the channel, which reconnects with a fresh handshake.
      const timeout = new Promise<never>((_, reject) => {
        timer = this.o.clock.setTimeout(() => {
          reject(new TransportError("console.daemon_offline", "The daemon did not answer in time."));
          void connection.transport.close().then(() => {
            if (!connection.closed) this.#schedule(connection, 0);
          });
        }, REQUEST_TIMEOUT_MS);
      });
      const result = await Promise.race([connection.transport.request(body, options), timeout]);
      this.#seen(connection);
      return result;
    } finally {
      if (timer) this.o.clock.clearTimeout(timer);
      if (priority) {
        connection.priorityInFlight--;
        connection.priorityWaiting.shift()?.();
      } else {
        connection.inFlight--;
        connection.waiting.shift()?.();
      }
    }
  }

  // ---- requests ----------------------------------------------------------------------------------------

  /** Send a request to an online daemon. Throws `console.daemon_offline`, a daemon refusal (`daemon.*`), or `console.daemon_error`. */
  async request<T extends RequestType>(
    daemonId: string,
    body: RequestBody<T>,
    options?: RequestOptions,
  ): Promise<ResultDataOf<T>> {
    const connection = this.#connections.get(daemonId);
    if (connection?.state.status !== "online") throw offline(daemonId);
    try {
      return await this.#send(connection, body, options);
    } catch (error) {
      throw toConsole(error, daemonId);
    }
  }

  /** Stored events from the daemon itself (read-through when the cache does not hold them). */
  async fetchEvents(daemonId: string, sessionId: string, afterSeq: number, limit: number) {
    const page = await this.request(daemonId, {
      type: "session.events",
      session_id: sessionId,
      after_seq: afterSeq,
      limit,
    });
    const fresh = this.o.cache.ingest(daemonId, page.events);
    for (const record of fresh) this.events.emit("event", { daemon_id: daemonId, record });
    return page;
  }

  /**
   * The full action of a truncated approval (DESIGN 6.1): `approval.get` chunks joined, parsed and checked against
   * `action_digest`. A mismatch throws `console.digest_mismatch`; the item must not be answerable.
   */
  async approvalAction(daemonId: string, approvalId: string, expectedDigest: string): Promise<Action> {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let total = 0;
    for (let n = 0; ; n++) {
      // Bounded: a daemon cannot make Console fetch or hold an unbounded action.
      if (n >= MAX_APPROVAL_CHUNKS)
        throw new ConsoleError("console.daemon_error", "The daemon's action needs too many approval.get chunks.", {
          details: { daemon_id: daemonId, max_chunks: MAX_APPROVAL_CHUNKS },
        });
      const part = await this.request(daemonId, { type: "approval.get", approval_id: approvalId, offset });
      if (part.total_bytes > MAX_APPROVAL_BYTES)
        throw new ConsoleError("console.daemon_error", "The daemon's action is larger than Console accepts.", {
          details: { daemon_id: daemonId, total_bytes: part.total_bytes, max_bytes: MAX_APPROVAL_BYTES },
        });
      if (part.action_digest !== expectedDigest)
        throw new ConsoleError("console.digest_mismatch", "The daemon's action digest changed under this approval.");
      const bytes = fromBase64Url(part.chunk_b64);
      chunks.push(bytes);
      offset += bytes.byteLength;
      total = part.total_bytes;
      if (!part.more) break;
      if (bytes.byteLength === 0)
        throw new ConsoleError("console.daemon_error", "approval.get made no progress.", {
          details: { daemon_id: daemonId },
        });
    }
    const joined = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      joined.set(chunk, at);
      at += chunk.byteLength;
    }
    let action: Action;
    try {
      action = JSON.parse(fromUtf8(joined)) as Action;
    } catch (cause) {
      throw new ConsoleError("console.digest_mismatch", "The full action is not valid JSON.", { cause });
    }
    const text = fromUtf8(joined);
    if (canonicalAction(action) !== text || (await actionDigest(action)) !== expectedDigest)
      throw new ConsoleError("console.digest_mismatch", "The full action does not match its digest.");
    return action;
  }

  /** Close one daemon's connection (unpair). */
  async remove(daemonId: string): Promise<void> {
    await this.#drop(daemonId);
    this.events.emit("daemon", { daemon_id: daemonId });
  }

  async #drop(daemonId: string): Promise<void> {
    const connection = this.#connections.get(daemonId);
    if (!connection) return;
    connection.closed = true;
    if (connection.timer) this.o.clock.clearTimeout(connection.timer);
    for (const timer of connection.lingers.values()) this.o.clock.clearTimeout(timer);
    for (const detach of connection.detach) detach();
    this.#connections.delete(daemonId);
    await connection.transport.close().catch(() => {});
  }

  /** Reconnect a daemon now (an admin asked, or a test advanced the network). */
  async reconnect(daemonId: string): Promise<void> {
    const connection = this.#connections.get(daemonId);
    if (!connection) return this.#ensure(daemonId);
    if (connection.timer) {
      this.o.clock.clearTimeout(connection.timer);
      connection.timer = undefined;
    }
    if (connection.state.status !== "online") await this.#connect(connection);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#connections.keys()].map((id) => this.#drop(id)));
  }

  /** What the API shows about one daemon. */
  view(record: DaemonRecord) {
    return {
      daemon_id: record.daemon_id,
      name: record.label ?? record.name,
      name_from_daemon: record.name,
      role: record.role,
      peer_id: record.peer_id,
      targets: { direct: record.direct_url, relay: record.relay_url },
      paired_at: record.paired_at,
      // Online means heard from now; offline shows the last time anything arrived.
      last_seen_at: this.isOnline(record.daemon_id) ? isoNow(this.o.clock) : record.last_seen_at,
      online: this.isOnline(record.daemon_id),
      protocol: record.protocol,
      version: record.version,
      child_isolation: record.child_isolation,
      send_actor: record.send_actor,
      connection: this.state(record.daemon_id),
      runners: this.runners(record.daemon_id),
      clock_skew_ms: this.skew(record.daemon_id),
      quota: this.o.cache.quota(record.daemon_id),
    };
  }
}

const offline = (daemonId: string) =>
  new ConsoleError("console.daemon_offline", "The daemon is offline.", { details: { daemon_id: daemonId } });

/** Map transport and daemon errors to Console's codes, keeping the daemon's code in `details`. */
export function toConsole(error: unknown, daemonId: string): ConsoleError {
  if (error instanceof ConsoleError) return error;
  // The daemon answered with a refusal: pass its own code and message through, with its details (DESIGN 12).
  if (error instanceof DaemonRequestError)
    return new ConsoleError(
      error.code.startsWith("daemon.") ? (error.code as `daemon.${string}`) : "console.daemon_error",
      error.message,
      {
        details: { ...(error.details ?? {}), daemon_id: daemonId, daemon: error.toJSON() },
        cause: error,
      },
    );
  if (error instanceof TransportError)
    return new ConsoleError("console.daemon_offline", error.message, {
      details: { daemon_id: daemonId, transport: error.toJSON() },
      cause: error,
    });
  return new ConsoleError("console.internal", "The daemon request failed.", { cause: error });
}
