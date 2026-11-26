import { UlidIds } from "@viewportai/core";
import type { Session, SessionEvent, Supervisor } from "@viewportai/daemon";
import {
  type Action,
  APPROVAL_CHUNK_BYTES,
  canonicalAction,
  canonicalize,
  DEFAULT_EVENTS_LIMIT,
  DEFAULT_LIST_LIMIT,
  DEFAULT_PAIR_TTL_MS,
  type ErrorShape,
  MAX_LIST_LIMIT,
  MAX_MESSAGE_BYTES,
  MAX_REQUEST_ID_LENGTH,
  type PeerInfo,
  type PeerRole,
  type PendingApprovalInfo,
  PROTOCOL_ID,
  type Push,
  parseRequest,
  parseServerMessage,
  type Request,
  type RequestOf,
  type RequestType,
  ResultData,
  type ResultDataOf,
  type Role,
  type SessionInfo,
} from "@viewportai/daemon/protocol";
import { eventRecord } from "@viewportai/daemon/server";
import { type Clock, isoAt, systemClock } from "../clock.js";
import { daemonIdOf, peerIdOf } from "../pairing/keys.js";
import { encodePairLink, type PairLink } from "../pairing/link.js";
import type { ConsoleIdentity } from "../store/identity.js";
import { Emitter } from "../util/emitter.js";
import { fromBase64Url, randomBytes, timingSafeEqualText, toBase64Url, utf8, utf8Length } from "../util/encoding.js";
import {
  type ConnectionPath,
  type ConnectionState,
  channelRejected,
  type DaemonNetwork,
  DaemonRequestError,
  type DaemonTarget,
  type DaemonTransport,
  type LocalDaemonAccess,
  type PairChannel,
  type RequestBody,
  type RequestOptions,
  TransportError,
} from "./transport.js";

/**
 * `inProcessDaemon(supervisor)`: a daemon's L3 endpoint in this process, over the real Supervisor library
 * (`@viewportai/daemon`), speaking `viewport.daemon/v1` exactly as the wire text says. Every message in both
 * directions is serialized and validated with the daemon's own zod schemas (`@viewportai/daemon/protocol`), so a
 * shape the real daemon would refuse fails here too.
 *
 * Where the Supervisor library has no counterpart for something the wire requires, this adapter implements it from
 * the wire text and says so at the spot (search for "WIRE GAP"): args truncation over 16 KiB, `approval.get`,
 * byte budgets and `more`, `session.updated` filtering, per-connection backpressure and `session.lagged`, roles,
 * peers, offers and the pair admission rule. Noise, the relay and the network are not simulated: `DaemonNetwork`
 * is the seam where the daemon's own client replaces this.
 */

/** Wire 8 error codes. Library-only codes are sent as `daemon.invalid_request` with the library code in details. */
const WIRE_CODES = new Set([
  "daemon.forbidden",
  "daemon.invalid_request",
  "daemon.session_not_found",
  "daemon.runner_not_found",
  "daemon.runner_unavailable",
  "daemon.session_ended",
  "daemon.approval_not_found",
  "daemon.approval_already_resolved",
  "daemon.updated_input_unsupported",
  "daemon.peer_unknown",
  "daemon.pair_offer_invalid",
  "daemon.pair_target_unreachable",
  "daemon.slow_consumer",
  "daemon.shutting_down",
  "daemon.idempotency_conflict",
  "daemon.capacity",
  "daemon.interrupted_by_restart",
  "daemon.crypto_unsupported",
  "daemon.approval_action_mismatch",
  "daemon.pair_not_confirmed",
]);

/** wire 3.2. */
const VIEWER_REQUESTS = new Set<RequestType>([
  "hello",
  "sessions.list",
  "session.subscribe",
  "session.unsubscribe",
  "session.events",
  "approval.get",
  "peer.leave",
  "ping",
]);
const CONTROLLER_REQUESTS = new Set<RequestType>([
  ...VIEWER_REQUESTS,
  "session.start",
  "session.input",
  "session.resize",
  "session.interrupt",
  "session.stop",
  "approval.respond",
]);
const OWNER_REQUESTS = new Set<RequestType>(
  [...CONTROLLER_REQUESTS, "pair.offer", "peers.list", "peers.revoke"].filter(
    (t) => t !== "approval.respond" && t !== "peer.leave",
  ) as RequestType[],
);
const allowed = (role: Role, type: RequestType): boolean =>
  (role === "owner" ? OWNER_REQUESTS : role === "controller" ? CONTROLLER_REQUESTS : VIEWER_REQUESTS).has(type);

/** wire 3.5 backpressure thresholds. */
export const BACKPRESSURE = {
  stopOutputAbove: 4 * 1024 * 1024,
  resumeBelow: 1024 * 1024,
  closeAbove: 16 * 1024 * 1024,
};

class WireError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function toWireError(error: unknown): ErrorShape {
  if (error instanceof WireError)
    return { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  const e = error as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof e?.code === "string" ? e.code : "daemon.invalid_request";
  const message = typeof e?.message === "string" ? e.message : "Request failed.";
  const details = typeof e?.details === "object" && e.details !== null ? (e.details as Record<string, unknown>) : {};
  if (WIRE_CODES.has(code)) return { code, message, ...(Object.keys(details).length ? { details } : {}) };
  // WIRE GAP: the library throws codes the wire does not define (daemon.input_unsupported, daemon.runner_failed).
  return { code: "daemon.invalid_request", message, details: { ...details, library_code: code } };
}

const MESSAGE_ID_PLACEHOLDER = "x".repeat(MAX_REQUEST_ID_LENGTH);
const RESULT_OVERHEAD = utf8Length(
  JSON.stringify({ type: "result", id: MESSAGE_ID_PLACEHOLDER, ok: true, data: { more: false } }),
);

/**
 * WIRE GAP (wire 3.6 "Size", daemon 5d2a278): a `SessionInfo` on the wire is at most 24 KiB: the 8 oldest pending
 * entries (with `pending_approvals_count` when more are open), each with args inline up to 2 KiB of JCS and `reason`
 * cut to 1024 code points; then `error.message`, `name`, `cwd` cut; then `attributes` dropped with
 * `attributes_truncated`. STAND-IN: a faithful copy of the daemon's `shapeInfo` (src/server/wire.ts), which is not
 * exported yet; import it when it is, so the two cannot drift.
 */
const MAX_SESSION_INFO_BYTES = 24 * 1024;
const MAX_INFO_PENDING = 8;
const MAX_INFO_ARGS_BYTES = 2 * 1024;
const CUT_CODE_POINTS = 1024;
const LAST_RESORT_CODE_POINTS = 128;

const cut = (text: string, points: number): string => {
  if (text.length <= points) return text;
  const all = [...text];
  return all.length <= points ? text : all.slice(0, points).join("");
};
const jcsBytes = (value: unknown): number => {
  try {
    return utf8Length(canonicalize(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};
const jsonBytes = (value: unknown): number => utf8Length(JSON.stringify(value));
const byRequest = (a: PendingApprovalInfo, b: PendingApprovalInfo): number =>
  a.requested_at < b.requested_at
    ? -1
    : a.requested_at > b.requested_at
      ? 1
      : a.approval_id < b.approval_id
        ? -1
        : a.approval_id > b.approval_id
          ? 1
          : 0;

function infoPending(pending: PendingApprovalInfo): PendingApprovalInfo {
  const small = jcsBytes(pending.action.args) <= MAX_INFO_ARGS_BYTES;
  return {
    ...pending,
    ...(small ? {} : { action: { ...pending.action, args: {} }, args_truncated: true as const }),
    ...(pending.reason === undefined ? {} : { reason: cut(pending.reason, CUT_CODE_POINTS) }),
  };
}

function wireSession(info: SessionInfo): SessionInfo {
  const all = [...info.pending_approvals].sort(byRequest);
  let out: SessionInfo = {
    ...info,
    pending_approvals: all.slice(0, MAX_INFO_PENDING).map(infoPending),
    ...(all.length > MAX_INFO_PENDING ? { pending_approvals_count: all.length } : {}),
  };
  if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  out = {
    ...out,
    ...(out.error ? { error: { ...out.error, message: cut(out.error.message, CUT_CODE_POINTS) } } : {}),
    ...(out.name === undefined ? {} : { name: cut(out.name, CUT_CODE_POINTS) }),
    cwd: cut(out.cwd, CUT_CODE_POINTS),
  };
  if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  if (out.attributes !== undefined) {
    const { attributes: _dropped, ...rest } = out;
    out = { ...rest, attributes_truncated: true } as SessionInfo;
    if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  }
  const short = (text: string) => cut(text, LAST_RESORT_CODE_POINTS);
  const { details: _details, ...error } = out.error ?? { code: "", message: "" };
  out = {
    ...out,
    runner: short(out.runner),
    cwd: short(out.cwd),
    ...(out.name === undefined ? {} : { name: short(out.name) }),
    ...(typeof out.signal === "string" ? { signal: short(out.signal) } : {}),
    ...(out.agent_session_id === undefined ? {} : { agent_session_id: short(out.agent_session_id) }),
    ...(out.error ? { error: { ...error, code: short(error.code), message: short(error.message) } } : {}),
    pending_approvals: out.pending_approvals.map((p) => ({
      ...p,
      action: {
        ...p.action,
        tool_name: short(p.action.tool_name),
        ...(p.action.call_id === undefined ? {} : { call_id: short(p.action.call_id) }),
      },
      ...(p.reason === undefined ? {} : { reason: short(p.reason) }),
    })),
  };
  while (jsonBytes(out) > MAX_SESSION_INFO_BYTES && out.pending_approvals.length > 1) {
    out = { ...out, pending_approvals: out.pending_approvals.slice(0, -1), pending_approvals_count: all.length };
  }
  return out;
}

/** The wire record of a stored event: the daemon's own shaping (3.8 truncation, 3.7 large events). */
const wireEvent = (sessionId: string, event: SessionEvent) => eventRecord(sessionId, event);

export interface InProcessDaemonOptions {
  /** `hello.daemon.name`. Default `in-process`. */
  name?: string;
  version?: string;
  /** What `hello` reports (wire 7). Default `home`. */
  childIsolation?: "home" | "none";
  /** `pair --confirm`: decide whether to admit a pairing viewer (wire 5.3). Default: admit. */
  confirm?: (peer: { peer_id: string; name?: string }) => boolean | Promise<boolean>;
  /** `local_pairing: false` makes `pair.offer` over the local socket fail with `daemon.forbidden`. */
  localPairing?: boolean;
  /** Targets advertised in offers. */
  directUrl?: string;
  relayUrl?: string;
  relayToken?: string;
  /** Offer expiry and `ping`. Default: the supervisor's `clock` when it has one (test supervisors do). */
  clock?: Clock;
}

interface Offer {
  offerId: string;
  secret: string;
  role: PeerRole;
  expiresAt: number;
  used: boolean;
  name?: string;
}

interface Peer extends PeerInfo {
  public_key_b64: string;
}

/** Fault injection for tests: what a hostile relay or a flaky network can do. */
export interface InProcessFaults {
  /** The next connect or pair attempt is answered with this unauthenticated `reject` frame. */
  reject(reject: ErrorShape): void;
  /** Close every open channel, optionally with an (unauthenticated) close reason. */
  drop(reason?: ErrorShape): void;
  /** While offline, every connect fails as unreachable and open channels drop. */
  offline(offline: boolean): void;
  /** Stop delivering messages to Console (a slow consumer); they queue with wire 3.5 backpressure. */
  pause(): void;
  resume(): void;
  /** Deliver a raw L3 text message to every open channel, as a broken or hostile daemon would. */
  inject(text: string): void;
}

export interface InProcessDaemon {
  readonly supervisor: Supervisor;
  readonly name: string;
  daemonId(): Promise<string>;
  /** `viewport-daemon pair` (or `pair.offer` from the owner): a single-use offer and its link (wire 5.2). */
  offer(options?: {
    role?: PeerRole;
    ttlMs?: number;
    name?: string;
    base?: string;
    targets?: ("direct" | "relay")[];
  }): Promise<{ offer_id: string; link: string; expires_at: string }>;
  /** `viewport-daemon peers`. */
  peers(): PeerInfo[];
  /** `viewport-daemon peers revoke`: removes the peer and closes its channels. */
  revoke(peerId: string): void;
  /** Owner-role access over the "local socket" (DESIGN 4.5). */
  local(): LocalDaemonAccess;
  readonly faults: InProcessFaults;
  /** Open channels, for assertions. */
  readonly channels: number;
  /** Send `bye` to every channel, close them, and close the supervisor. */
  close(): Promise<void>;
  /** @internal the network's entry points. */
  readonly endpoint: InProcessEndpoint;
}

/** @internal */
export interface InProcessEndpoint {
  connect(publicKey: Uint8Array, path: ConnectionPath): DaemonTransport;
  pair(link: PairLink, viewer: { publicKey: Uint8Array; name: string }, path: "direct" | "relay"): Promise<PairChannel>;
}

export function inProcessDaemon(supervisor: Supervisor, options: InProcessDaemonOptions = {}): InProcessDaemon {
  return new InProcessDaemonImpl(supervisor, options);
}

class InProcessDaemonImpl implements InProcessDaemon, InProcessEndpoint {
  readonly name: string;
  readonly #clock: Clock;
  readonly #ids: { next(prefix: string): string };
  readonly #offers = new Map<string, Offer>();
  readonly #peers = new Map<string, Peer>();
  readonly #channels = new Set<InProcessChannel>();
  /** approval id to session id, learned from every SessionInfo seen (for `approval.get`). */
  readonly #approvalSessions = new Map<string, string>();
  /** Per session: status and open approvals last pushed, so `session.updated` goes out only on a change. */
  readonly #lastPushed = new Map<string, string>();
  #watch: AbortController | undefined;
  #pendingReject: ErrorShape | undefined;
  #offline = false;
  #paused = false;
  #closed = false;

  constructor(
    readonly supervisor: Supervisor,
    readonly options: InProcessDaemonOptions,
  ) {
    this.name = options.name ?? "in-process";
    const withClock = supervisor as Supervisor & { clock?: Clock; ids?: { next(prefix: string): string } };
    this.#clock = options.clock ?? withClock.clock ?? systemClock;
    this.#ids = withClock.ids ?? new UlidIds({ clock: this.#clock });
  }

  get endpoint(): InProcessEndpoint {
    return this;
  }

  get channels(): number {
    return this.#channels.size;
  }

  async daemonId(): Promise<string> {
    return daemonIdOf((await this.supervisor.identity()).publicKey);
  }

  async offer(
    o: { role?: PeerRole; ttlMs?: number; name?: string; base?: string; targets?: ("direct" | "relay")[] } = {},
  ) {
    const identity = await this.supervisor.identity();
    const offerId = this.#ids.next("off");
    const secret = randomBytes(32);
    const expiresAt = this.#clock.now() + (o.ttlMs ?? DEFAULT_PAIR_TTL_MS);
    const targets = o.targets ?? ["direct"];
    const link = encodePairLink(
      {
        daemonPublicKey: identity.publicKey,
        offerId,
        secret,
        ...(targets.includes("direct")
          ? { directUrl: this.options.directUrl ?? "ws://127.0.0.1:7070/v1/connect" }
          : {}),
        ...(targets.includes("relay")
          ? {
              relayUrl: this.options.relayUrl ?? "wss://relay.invalid",
              ...(this.options.relayToken ? { relayToken: this.options.relayToken } : {}),
            }
          : {}),
        name: o.name ?? this.name,
      },
      o.base,
    );
    this.#offers.set(offerId, {
      offerId,
      secret: toBase64Url(secret),
      role: o.role ?? "controller",
      expiresAt,
      used: false,
      ...(o.name ? { name: o.name } : {}),
    });
    return { offer_id: offerId, link, expires_at: isoAt(expiresAt) };
  }

  peers(): PeerInfo[] {
    return [...this.#peers.values()].map(({ public_key_b64: _k, ...info }) => info);
  }

  revoke(peerId: string): void {
    this.#peers.delete(peerId);
    for (const channel of [...this.#channels]) if (channel.peerId === peerId) channel.terminate();
  }

  local(): LocalDaemonAccess {
    const channel = new InProcessChannel(this, "local", { role: "owner", peerId: undefined });
    let opened: Promise<void> | undefined;
    const ready = () => (opened ??= channel.open());
    return {
      hello: async () => {
        await ready();
        return channel.request({ type: "hello", protocols: [PROTOCOL_ID], client: { name: "console", version: "0" } });
      },
      offer: async (body) => {
        await ready();
        return channel.request({ type: "pair.offer", ...body });
      },
      close: () => channel.close(),
    };
  }

  get faults(): InProcessFaults {
    return {
      reject: (reject) => {
        this.#pendingReject = reject;
      },
      drop: (reason) => {
        for (const channel of [...this.#channels]) channel.terminate(reason);
      },
      offline: (offline) => {
        this.#offline = offline;
        if (offline) for (const channel of [...this.#channels]) channel.terminate();
      },
      pause: () => {
        this.#paused = true;
      },
      resume: () => {
        this.#paused = false;
        for (const channel of this.#channels) channel.drain();
      },
      inject: (text) => {
        for (const channel of this.#channels) channel.enqueue(text, undefined);
      },
    };
  }

  get paused(): boolean {
    return this.#paused;
  }

  get clock(): Clock {
    return this.#clock;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const channel of [...this.#channels])
      channel.terminate({ code: "daemon.shutting_down", message: "The daemon is shutting down." }, true);
    this.#watch?.abort();
    await this.supervisor.close();
  }

  // ---- network entry points -------------------------------------------------------------------------------

  connect(publicKey: Uint8Array, path: ConnectionPath): DaemonTransport {
    return new InProcessChannel(this, path, { publicKey });
  }

  async pair(
    link: PairLink,
    viewer: { publicKey: Uint8Array; name: string },
    path: "direct" | "relay",
  ): Promise<PairChannel> {
    this.#checkReachable();
    const identity = await this.supervisor.identity();
    if (toBase64Url(identity.publicKey) !== link.daemonPublicKeyB64) {
      // The handshake to `k` cannot complete: whoever answers does not hold that key.
      throw new TransportError("console.daemon_offline", "The daemon at this target does not hold the link's key.");
    }
    const offer = this.#offers.get(link.offerId);
    const valid =
      offer !== undefined &&
      !offer.used &&
      offer.expiresAt > this.#clock.now() &&
      timingSafeEqualText(offer.secret, toBase64Url(link.secret));
    if (!valid)
      throw rejected({ code: "daemon.pair_offer_invalid", message: "The offer is unknown, expired or used." });
    const peerId = await peerIdOf(viewer.publicKey);
    const channel = new InProcessChannel(this, path, {
      admission: { offer, peer: { peer_id: peerId, public_key_b64: toBase64Url(viewer.publicKey), name: viewer.name } },
    });
    await channel.open();
    return {
      handshake: { daemon: await this.#info(), role: offer.role, peer_id: peerId },
      transport: channel,
      path,
    };
  }

  // ---- used by channels -----------------------------------------------------------------------------------

  #checkReachable(): void {
    if (this.#closed || this.#offline) throw new TransportError("console.daemon_offline", "The daemon is unreachable.");
    const reject = this.#pendingReject;
    if (reject) {
      this.#pendingReject = undefined;
      throw rejected(reject);
    }
  }

  /** Session mode: the viewer's key must be a known peer (wire 4.3). */
  async admit(channel: InProcessChannel, publicKey: Uint8Array): Promise<{ role: Role; peerId: string }> {
    this.#checkReachable();
    const peerId = await peerIdOf(publicKey);
    const peer = this.#peers.get(peerId);
    if (!peer || peer.public_key_b64 !== toBase64Url(publicKey))
      throw rejected({ code: "daemon.peer_unknown", message: "Unknown peer." });
    this.#register(channel);
    return { role: peer.role, peerId };
  }

  attachLocal(channel: InProcessChannel): void {
    this.#checkReachable();
    this.#register(channel);
  }

  /** Pair mode, step 5: the first transport message burns the offer (compare and set) and stores the peer. */
  async admitPairing(admission: Admission): Promise<void> {
    const { offer, peer } = admission;
    if (offer.used || offer.expiresAt <= this.#clock.now())
      throw rejected({ code: "daemon.pair_offer_invalid", message: "The offer was used or expired." });
    if (this.options.confirm && !(await this.options.confirm({ peer_id: peer.peer_id, name: peer.name }))) {
      throw rejected({ code: "daemon.pair_not_confirmed", message: "The operator did not confirm this pairing." });
    }
    if (offer.used) throw rejected({ code: "daemon.pair_offer_invalid", message: "The offer was used." });
    offer.used = true;
    this.#peers.set(peer.peer_id, {
      peer_id: peer.peer_id,
      public_key_b64: peer.public_key_b64,
      ...(peer.name ? { name: peer.name } : {}),
      role: offer.role,
      paired_at: isoAt(this.#clock.now()),
    });
  }

  attachPaired(channel: InProcessChannel): void {
    this.#register(channel);
  }

  #register(channel: InProcessChannel): void {
    this.#channels.add(channel);
    this.#ensureWatch();
  }

  unregister(channel: InProcessChannel): void {
    this.#channels.delete(channel);
  }

  /** One `supervisor.watch()` feeds `session.updated` to every channel (wire 3.4). */
  #ensureWatch(): void {
    if (this.#watch) return;
    const controller = new AbortController();
    this.#watch = controller;
    void (async () => {
      try {
        for await (const info of this.supervisor.watch({ signal: controller.signal })) this.#onSession(info);
      } catch {
        // aborted or the supervisor closed
      }
    })();
  }

  #onSession(info: SessionInfo): void {
    for (const p of info.pending_approvals) this.#approvalSessions.set(p.approval_id, info.id);
    // WIRE GAP (3.4): the library notifies on every record write; the wire pushes on create, status change and
    // pending-approval change only.
    const signature = `${info.status}|${info.pending_approvals.map((p) => p.approval_id).join(",")}`;
    if (this.#lastPushed.get(info.id) === signature) return;
    this.#lastPushed.set(info.id, signature);
    const push = { type: "session.updated", session: wireSession(info) };
    for (const channel of this.#channels) if (channel.authenticated) channel.send(push);
  }

  async #info() {
    return { id: await this.daemonId(), name: this.name, version: this.options.version ?? "0.31.0" };
  }

  // ---- request handlers (wire 3.3) ----------------------------------------------------------------------

  async handle(channel: InProcessChannel, request: Request): Promise<{ data: unknown; after?: () => void }> {
    const s = this.supervisor;
    switch (request.type) {
      case "hello": {
        if (!request.protocols.includes(PROTOCOL_ID))
          throw new WireError("daemon.invalid_request", `No protocol in common; this daemon speaks ${PROTOCOL_ID}.`);
        return {
          data: {
            protocol: PROTOCOL_ID,
            daemon: await this.#info(),
            role: channel.role,
            runners: await s.runners(),
            child_isolation: this.options.childIsolation ?? "home",
          },
        };
      }
      case "ping":
        return { data: { at: isoAt(this.#clock.now()) } };
      case "sessions.list":
        return { data: await this.#list(request) };
      case "session.subscribe": {
        const session = await this.#session(request.session_id);
        const info = session.info;
        const earliest = await firstSeq(session);
        const afterSeq = request.after_seq ?? 0;
        return {
          data: { session: wireSession(info), earliest_seq: earliest, latest_seq: info.last_seq },
          after: () => channel.subscribe(session, afterSeq),
        };
      }
      case "session.unsubscribe":
        channel.unsubscribe(request.session_id);
        return { data: {} };
      case "session.events":
        return { data: await this.#events(request) };
      case "session.start": {
        const { runner, cwd, idempotency_key, tenant, prompt, name, model, env, resume, command, args, terminal } =
          request;
        const runnerOptions: Record<string, unknown> = {
          ...(command === undefined ? {} : { command }),
          ...(args === undefined ? {} : { args }),
          ...(terminal === undefined ? {} : { terminal }),
          ...(request.cols === undefined ? {} : { cols: request.cols }),
          ...(request.rows === undefined ? {} : { rows: request.rows }),
          ...(resume === undefined ? {} : { resume }),
        };
        const session = await s.start(
          runner as never,
          {
            cwd,
            ...runnerOptions,
            ...(prompt === undefined ? {} : { prompt }),
            ...(name === undefined ? {} : { name }),
            ...(model === undefined ? {} : { model }),
            ...(env === undefined ? {} : { env }),
            ...(idempotency_key === undefined ? {} : { idempotencyKey: idempotency_key }),
            ...(tenant === undefined ? {} : { tenant }),
          } as never,
        );
        return { data: { session: wireSession(session.info) } };
      }
      case "session.input": {
        const session = await this.#session(request.session_id);
        await session.input(request.text ?? fromBase64Url(request.data_b64 ?? ""));
        return { data: {} };
      }
      case "session.resize": {
        const session = await this.#session(request.session_id);
        await session.resize(request.cols, request.rows);
        return { data: {} };
      }
      case "session.interrupt": {
        const session = await this.#session(request.session_id);
        await session.interrupt();
        return { data: {} };
      }
      case "session.stop": {
        const session = await this.#session(request.session_id);
        const info = await session.stop(request.grace_ms === undefined ? {} : { graceMs: request.grace_ms });
        return { data: { session: wireSession(info) } };
      }
      case "approval.respond": {
        const result = await s.respond(request.approval_id, {
          decision: request.decision,
          resolvedBy: `peer:${channel.peerId}`,
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.updated_input === undefined ? {} : { updatedInput: request.updated_input }),
          ...(request.actor === undefined ? {} : { actor: request.actor }),
          ...(request.action_digest === undefined ? {} : { actionDigest: request.action_digest }),
        });
        return { data: result };
      }
      case "approval.get":
        return { data: await this.#approvalGet(request.approval_id, request.offset ?? 0) };
      case "pair.offer": {
        if (this.options.localPairing === false)
          throw new WireError("daemon.forbidden", "This daemon does not allow pairing over the local socket.");
        const targets: ("direct" | "relay")[] = [];
        if (request.direct_url !== undefined) targets.push("direct");
        if (request.relay_url !== undefined) targets.push("relay");
        return {
          data: await this.offer({
            ...(request.role === undefined ? {} : { role: request.role }),
            ...(request.ttl_ms === undefined ? {} : { ttlMs: request.ttl_ms }),
            ...(request.name === undefined ? {} : { name: request.name }),
            targets: targets.length ? targets : ["direct"],
          }),
        };
      }
      case "peers.list":
        return { data: { peers: this.peers() } };
      case "peers.revoke": {
        const known = this.#peers.has(request.peer_id);
        this.revoke(request.peer_id);
        if (!known) throw new WireError("daemon.invalid_request", "No such peer.");
        return { data: {} };
      }
      case "peer.leave": {
        const peerId = channel.peerId;
        return {
          data: {},
          after: () => {
            if (peerId) this.revoke(peerId);
          },
        };
      }
    }
  }

  async #session(id: string): Promise<Session> {
    const session = await this.supervisor.get(id);
    if (!session) throw new WireError("daemon.session_not_found", `No session ${id}.`);
    return session;
  }

  /** WIRE GAP (3.3 byte budgets): the library returns arrays; the wire pages by `limit`, 60 KiB and `more`. */
  async #list(request: RequestOf<"sessions.list">): Promise<ResultDataOf<"sessions.list">> {
    const limit = request.limit ?? DEFAULT_LIST_LIMIT;
    const filter = {
      ...(request.status ? { status: request.status } : {}),
      ...(request.pending_approvals ? { pendingApprovals: true } : {}),
      ...(request.tenant ? { tenant: request.tenant } : {}),
      ...(request.before ? { before: request.before } : {}),
    };
    const fetched = await this.supervisor.list({ ...filter, limit: Math.min(limit + 1, MAX_LIST_LIMIT) });
    let more = fetched.length > limit;
    const candidates = fetched.slice(0, limit);
    if (!more && fetched.length === MAX_LIST_LIMIT && candidates.length > 0) {
      more = (await this.supervisor.list({ ...filter, limit: 1, before: candidates.at(-1)!.id })).length > 0;
    }
    const sessions: SessionInfo[] = [];
    let bytes = RESULT_OVERHEAD + utf8Length('"sessions":[],');
    for (const info of candidates) {
      for (const p of info.pending_approvals) this.#approvalSessions.set(p.approval_id, info.id);
      const wire = wireSession(info);
      const size = utf8Length(JSON.stringify(wire)) + 1;
      if (bytes + size > MAX_MESSAGE_BYTES) {
        more = true;
        break;
      }
      bytes += size;
      sessions.push(wire);
    }
    return { sessions, more };
  }

  /** WIRE GAP (3.3 byte budgets): pages stored events by `limit` and 60 KiB, with `more`. */
  async #events(request: RequestOf<"session.events">): Promise<ResultDataOf<"session.events">> {
    const session = await this.#session(request.session_id);
    const latest = session.info.last_seq;
    const earliest = await firstSeq(session);
    const limit = request.limit ?? DEFAULT_EVENTS_LIMIT;
    const events: ReturnType<typeof wireEvent>[] = [];
    let more = false;
    let bytes = RESULT_OVERHEAD + utf8Length(`"events":[],"earliest_seq":${earliest},"latest_seq":${latest},`) + 2 * 16;
    if (request.after_seq < latest) {
      for await (const event of session.events({ afterSeq: request.after_seq })) {
        if (events.length >= limit) {
          more = true;
          break;
        }
        const wire = wireEvent(session.id, event);
        const size = utf8Length(JSON.stringify(wire)) + 1;
        if (bytes + size > MAX_MESSAGE_BYTES) {
          more = true;
          break;
        }
        bytes += size;
        events.push(wire);
        if (event.seq >= latest) break;
      }
    }
    return { events: events as never, earliest_seq: earliest, latest_seq: latest, more };
  }

  /** WIRE GAP (3.8 step 9): the library has no `approval.get`; served from the session's event log. */
  async #approvalGet(approvalId: string, offset: number): Promise<ResultDataOf<"approval.get">> {
    const notFound = () => new WireError("daemon.approval_not_found", `No approval ${approvalId}.`);
    let sessionId = this.#approvalSessions.get(approvalId);
    if (!sessionId) {
      for (const info of await this.supervisor.list({ pendingApprovals: true, limit: MAX_LIST_LIMIT })) {
        for (const p of info.pending_approvals) this.#approvalSessions.set(p.approval_id, info.id);
      }
      sessionId = this.#approvalSessions.get(approvalId);
    }
    if (!sessionId) throw notFound();
    const session = await this.supervisor.get(sessionId);
    if (!session) throw notFound();
    let found: { action: Action; action_digest: string } | undefined;
    const latest = session.info.last_seq;
    if (latest > 0) {
      for await (const event of session.events({ afterSeq: 0 })) {
        if (event.type === "approval_requested" && event.approval_id === approvalId) {
          found = { action: event.action, action_digest: event.action_digest };
          break;
        }
        if (event.seq >= latest) break;
      }
    }
    if (!found) throw notFound();
    const bytes = utf8(canonicalAction(found.action));
    if (offset > bytes.byteLength)
      throw new WireError("daemon.invalid_request", "offset is past the end of the action.", {
        total_bytes: bytes.byteLength,
      });
    const chunk = bytes.subarray(offset, offset + APPROVAL_CHUNK_BYTES);
    return {
      approval_id: approvalId,
      action_digest: found.action_digest,
      total_bytes: bytes.byteLength,
      offset,
      chunk_b64: toBase64Url(chunk),
      more: offset + chunk.byteLength < bytes.byteLength,
    };
  }
}

/** The first stored seq (0 when the session has none). */
async function firstSeq(session: Session): Promise<number> {
  if (session.info.last_seq === 0) return 0;
  for await (const event of session.events({ afterSeq: 0 })) return event.seq;
  return 0;
}

const rejected = (claimed: ErrorShape): TransportError => {
  const shape = channelRejected(claimed);
  return new TransportError("channel.rejected", shape.message, shape.details);
};

interface Admission {
  offer: Offer;
  peer: { peer_id: string; public_key_b64: string; name: string };
}

interface Queued {
  text: string;
  bytes: number;
  /** For `event` pushes of `output` events: the session and seq, so backpressure can skip them. */
  output?: { sessionId: string; seq: number };
}

/**
 * One channel: the daemon's end (role, subscriptions, outbound queue with wire 3.5 backpressure) and Console's end
 * (request ids, result matching, push and state listeners), joined by serialized L3 text.
 */
class InProcessChannel implements DaemonTransport {
  #state: ConnectionState = { status: "connecting" };
  readonly #events = new Emitter<{ push: Push; state: ConnectionState }>();
  readonly #pending = new Map<string, { type: RequestType; resolve(v: unknown): void; reject(e: unknown): void }>();
  readonly #subscriptions = new Map<string, AbortController>();
  /** Last seq seen per subscribed session, and the first skipped output seq while output is held back. */
  readonly #lastSeq = new Map<string, number>();
  readonly #skippedFrom = new Map<string, number>();
  readonly #queue: Queued[] = [];
  #queued = 0;
  #holdingOutput = false;
  #draining = false;
  #nextId = 0;
  role: Role = "viewer";
  peerId: string | undefined;
  #admission: Admission | undefined;
  #admitted: Promise<void> | undefined;

  constructor(
    readonly daemon: InProcessDaemonImpl,
    readonly path: ConnectionPath,
    readonly auth: { publicKey?: Uint8Array; role?: Role; peerId?: string | undefined; admission?: Admission },
  ) {
    this.#admission = auth.admission;
    // After pairing, reopening this channel is a session-mode connect with the same key (wire 5.3 step 6).
    if (auth.admission && !auth.publicKey) auth.publicKey = fromBase64Url(auth.admission.peer.public_key_b64);
  }

  get state(): ConnectionState {
    return this.#state;
  }

  get authenticated(): boolean {
    return this.#state.status === "online" && this.#admission === undefined;
  }

  #setState(state: ConnectionState): void {
    this.#state = state;
    this.#events.emit("state", state);
  }

  onPush(listener: (push: Push) => void): () => void {
    return this.#events.on("push", listener);
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    return this.#events.on("state", listener);
  }

  async open(): Promise<void> {
    if (this.#state.status === "online") return;
    this.#setState({ status: "connecting" });
    try {
      if (this.#admission) {
        // Pair mode: message 2 is sent; admission waits for the first transport message.
        this.role = this.#admission.offer.role;
        this.peerId = this.#admission.peer.peer_id;
        this.daemon.attachPaired(this);
      } else if (this.auth.role === "owner") {
        this.role = "owner";
        this.daemon.attachLocal(this);
      } else {
        const admitted = await this.daemon.admit(this, this.auth.publicKey!);
        this.role = admitted.role;
        this.peerId = admitted.peerId;
      }
    } catch (error) {
      if (error instanceof TransportError && error.code === "channel.rejected") {
        this.#setState({ status: "refused", reason: error.toJSON() });
      } else this.#setState({ status: "offline" });
      throw error;
    }
    this.#setState({ status: "online", path: this.path });
  }

  async request<T extends RequestType>(body: RequestBody<T>, options: RequestOptions = {}): Promise<ResultDataOf<T>> {
    if (this.#state.status !== "online")
      throw new TransportError("console.daemon_offline", "The channel to the daemon is not open.");
    const id = options.id ?? `c${++this.#nextId}`;
    const { type, ...rest } = body as RequestBody<T> & { type: T };
    const text = JSON.stringify({ type, id, ...rest });
    const result = new Promise<ResultDataOf<T>>((resolve, reject) => {
      this.#pending.set(id, { type, resolve: resolve as (v: unknown) => void, reject });
      options.signal?.addEventListener(
        "abort",
        () => {
          this.#pending.delete(id);
          reject(options.signal?.reason);
        },
        { once: true },
      );
    });
    void this.#serve(text);
    return result;
  }

  /** The daemon's side of one request: parse with the daemon's parser, check the role, run, answer once. */
  async #serve(text: string): Promise<void> {
    const parsed = parseRequest(text);
    if (!parsed.ok) {
      if (parsed.error.code === "channel.message_too_large") return this.terminate(parsed.error, false, true);
      if (parsed.id !== undefined) this.send({ type: "result", id: parsed.id, ok: false, error: parsed.error });
      return;
    }
    const request = parsed.value;
    if (this.#admission) {
      // wire 5.3 step 5: the first transport message admits a pairing viewer (and may wait for --confirm).
      const admission = this.#admission;
      this.#admitted ??= this.daemon.admitPairing(admission).then(
        () => {
          this.#admission = undefined;
        },
        (error: unknown) => {
          const claimed = error instanceof TransportError ? (error.details?.reject as ErrorShape) : undefined;
          this.terminate(claimed);
        },
      );
      await this.#admitted;
      if (this.#admission || this.#state.status !== "online") return;
    }
    if (!allowed(this.role, request.type)) {
      this.send({
        type: "result",
        id: request.id,
        ok: false,
        error: { code: "daemon.forbidden", message: `A ${this.role} may not send ${request.type}.` },
      });
      return;
    }
    let outcome: { data: unknown; after?: () => void };
    try {
      outcome = await this.daemon.handle(this, request);
    } catch (error) {
      this.send({ type: "result", id: request.id, ok: false, error: toWireError(error) });
      return;
    }
    this.send({ type: "result", id: request.id, ok: true, data: outcome.data });
    outcome.after?.();
  }

  subscribe(session: Session, afterSeq: number): void {
    this.unsubscribe(session.id);
    const controller = new AbortController();
    this.#subscriptions.set(session.id, controller);
    void (async () => {
      try {
        for await (const event of session.events({ afterSeq, signal: controller.signal })) {
          if (controller.signal.aborted) return;
          this.send({ type: "event", ...wireEvent(session.id, event) });
        }
      } catch {
        // aborted
      }
    })();
  }

  unsubscribe(sessionId: string): void {
    this.#subscriptions.get(sessionId)?.abort();
    this.#subscriptions.delete(sessionId);
    this.#skippedFrom.delete(sessionId);
  }

  /** Daemon side: queue one message for Console, applying wire 3.5 backpressure. */
  send(message: Record<string, unknown>): void {
    if (this.#state.status !== "online") return;
    const text = JSON.stringify(message);
    const event =
      message.type === "event" ? (message as { session_id: string; seq: number; event: { type: string } }) : undefined;
    if (event) this.#lastSeq.set(event.session_id, event.seq);
    if (event?.event.type === "output" && this.#holdingOutput) {
      if (!this.#skippedFrom.has(event.session_id)) this.#skippedFrom.set(event.session_id, event.seq);
      return;
    }
    this.enqueue(text, event?.event.type === "output" ? { sessionId: event.session_id, seq: event.seq } : undefined);
  }

  enqueue(text: string, output: Queued["output"]): void {
    const bytes = utf8Length(text);
    this.#queue.push({ text, bytes, ...(output ? { output } : {}) });
    this.#queued += bytes;
    if (this.#queued > BACKPRESSURE.closeAbove) {
      this.terminate({ code: "daemon.slow_consumer", message: "The viewer is not reading fast enough." });
      return;
    }
    if (this.#queued > BACKPRESSURE.stopOutputAbove) this.#holdingOutput = true;
    this.drain();
  }

  drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    queueMicrotask(() => {
      this.#draining = false;
      while (this.#queue.length > 0 && !this.daemon.paused && this.#state.status === "online") {
        const next = this.#queue.shift()!;
        this.#queued -= next.bytes;
        this.#receive(next.text);
        this.#maybeResumeOutput();
      }
    });
  }

  /** Below 1 MiB, resume output and send one `session.lagged` per session that skipped some (wire 3.5). */
  #maybeResumeOutput(): void {
    if (!this.#holdingOutput || this.#queued >= BACKPRESSURE.resumeBelow) return;
    this.#holdingOutput = false;
    for (const [sessionId, skippedFrom] of this.#skippedFrom) {
      const resumeFrom = (this.#lastSeq.get(sessionId) ?? skippedFrom) + 1;
      this.enqueue(
        JSON.stringify({
          type: "session.lagged",
          session_id: sessionId,
          skipped_from_seq: skippedFrom,
          resume_from_seq: resumeFrom,
        }),
        undefined,
      );
    }
    this.#skippedFrom.clear();
  }

  /** Console side: validate one message with the daemon's schemas and dispatch it. */
  #receive(text: string): void {
    const parsed = parseServerMessage(text);
    if (!parsed.ok) {
      this.terminate({ code: "channel.protocol_error", message: parsed.error.message }, false, true);
      return;
    }
    const message = parsed.value;
    if (message === undefined) return; // unknown push or event type: ignored (wire 2, 9)
    if (message.type === "result") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (!message.ok) {
        pending.reject(new DaemonRequestError(message.error));
        return;
      }
      const data = ResultData[pending.type].safeParse(message.data);
      if (!data.success) {
        pending.reject(
          new TransportError("channel.protocol_error", `The ${pending.type} result does not match the schema.`),
        );
        return;
      }
      pending.resolve(data.data);
      return;
    }
    this.#events.emit("push", message as Push);
  }

  /** Close this channel from the daemon's side, with an optional (advisory) reason. */
  terminate(reason?: ErrorShape, bye = false, protocol = false): void {
    if (this.#state.status !== "online" && this.#state.status !== "connecting") return;
    // A close follows what was already sent, as on a real socket (unless the reader is stalled).
    if (!protocol && !this.daemon.paused) {
      while (this.#queue.length > 0) this.#receive(this.#queue.shift()!.text);
    }
    if (bye && reason) this.#receive(JSON.stringify({ type: "bye", reason }));
    for (const controller of this.#subscriptions.values()) controller.abort();
    this.#subscriptions.clear();
    this.daemon.unregister(this);
    const shape = protocol && reason ? reason : reason ? channelRejected(reason) : undefined;
    for (const pending of this.#pending.values()) {
      pending.reject(
        shape?.code === "channel.rejected"
          ? new TransportError("channel.rejected", shape.message, shape.details)
          : new TransportError(
              protocol ? "channel.protocol_error" : "console.daemon_offline",
              "The channel closed before the result arrived.",
            ),
      );
    }
    this.#pending.clear();
    this.#queue.length = 0;
    this.#queued = 0;
    this.#setState(shape ? { status: "offline", reason: shape } : { status: "offline" });
  }

  async close(): Promise<void> {
    this.terminate();
  }
}

/** A `DaemonNetwork` over in-process daemons: targets resolve by `daemon_id`. */
export interface InProcessNetwork extends DaemonNetwork {
  add(daemon: InProcessDaemon): Promise<void>;
  remove(daemon: InProcessDaemon): Promise<void>;
  /** The daemon `local()` returns (DESIGN 4.5's "same OS user" daemon). */
  setLocal(daemon: InProcessDaemon | undefined): void;
}

export function inProcessNetwork(): InProcessNetwork {
  const byId = new Map<string, InProcessDaemon>();
  let localDaemon: InProcessDaemon | undefined;
  const find = async (publicKeyB64: string): Promise<InProcessDaemon | undefined> => {
    const id = await daemonIdOf(fromBase64Url(publicKeyB64));
    return byId.get(id);
  };
  return {
    async add(daemon) {
      byId.set(await daemon.daemonId(), daemon);
    },
    async remove(daemon) {
      byId.delete(await daemon.daemonId());
    },
    setLocal(daemon) {
      localDaemon = daemon;
    },
    connect(target: DaemonTarget, identity: ConsoleIdentity): DaemonTransport {
      return lazyTransport(async () => {
        const daemon = await find(target.publicKeyB64);
        if (!daemon) throw new TransportError("console.daemon_offline", "The daemon is unreachable.");
        const path: ConnectionPath = target.prefer ?? (target.directUrl ? "direct" : "relay");
        return daemon.endpoint.connect(identity.publicKey, path);
      });
    },
    async pair(link, o) {
      const daemon = await find(link.daemonPublicKeyB64);
      if (!daemon) throw new TransportError("console.daemon_offline", "The daemon is unreachable.");
      return daemon.endpoint.pair(link, { publicKey: o.identity.publicKey, name: o.name }, o.target);
    },
    async local() {
      return localDaemon?.local();
    },
  };
}

/** A transport whose underlying channel is created on `open()` (each open is a fresh handshake). */
function lazyTransport(create: () => Promise<DaemonTransport>): DaemonTransport {
  let inner: DaemonTransport | undefined;
  let state: ConnectionState = { status: "offline" };
  const events = new Emitter<{ push: Push; state: ConnectionState }>();
  const setState = (next: ConnectionState) => {
    state = next;
    events.emit("state", next);
  };
  return {
    get state() {
      return state;
    },
    async open() {
      if (inner && inner.state.status === "online") return;
      setState({ status: "connecting" });
      let channel: DaemonTransport;
      try {
        channel = await create();
      } catch (error) {
        setState({ status: "offline" });
        throw error;
      }
      inner = channel;
      channel.onPush((push) => {
        if (inner === channel) events.emit("push", push);
      });
      channel.onState((next) => {
        if (inner === channel && next.status !== "connecting") setState(next);
      });
      try {
        await channel.open();
      } catch (error) {
        if (channel.state.status === "refused") setState(channel.state);
        else setState({ status: "offline" });
        throw error;
      }
      setState(channel.state);
    },
    request(body, options) {
      if (!inner) return Promise.reject(new TransportError("console.daemon_offline", "The channel is not open."));
      return inner.request(body, options);
    },
    onPush: (listener) => events.on("push", listener),
    onState: (listener) => events.on("state", listener),
    async close() {
      const channel = inner;
      inner = undefined;
      await channel?.close();
      setState({ status: "offline" });
    },
  };
}
