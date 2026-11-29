import type {
  DaemonInfo,
  ErrorShape,
  PeerRole,
  Push,
  RequestOf,
  RequestType,
  ResultDataOf,
} from "@viewportai/daemon/protocol";
import type { PairLink } from "../pairing/link.js";
import type { ConsoleIdentity } from "../store/identity.js";

/**
 * How Console reaches daemons, at the L3 level (DESIGN 3.2, Build note). Everything above this file speaks only
 * these interfaces; `inProcessDaemon` implements them today over the real Supervisor, and the daemon's own client
 * (Noise over Direct and Relay) implements them when it lands. `describeDaemonTransport` in
 * `@viewportai/console/testing/vitest` is the contract both must pass.
 */

export type ConnectionPath = "direct" | "relay" | "local";

/**
 * A connection's state (DESIGN 4.6). `refused` and the `reason` of `offline` come from unauthenticated `reject`
 * frames or close reasons: always `channel.rejected` with the claimed code in `details.reject`, advisory only.
 */
export type ConnectionState =
  | { status: "connecting" }
  | { status: "online"; path: ConnectionPath }
  | { status: "offline"; reason?: ErrorShape }
  | { status: "refused"; reason: ErrorShape };

/** A request as callers write it: the transport assigns `id` unless one is given. */
export type RequestBody<T extends RequestType> = Omit<RequestOf<T>, "id"> & { type: T };

/** A `result` with `ok: false` from an authenticated daemon: its code is the daemon's own (wire 3.1). */
export class DaemonRequestError extends Error {
  override readonly name = "DaemonRequestError";
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(error: ErrorShape) {
    super(error.message);
    this.code = error.code;
    this.details = error.details;
  }

  toJSON(): ErrorShape {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

/** The request never got a result: the channel is down, was refused, or broke the protocol. */
export class TransportError extends Error {
  override readonly name = "TransportError";
  constructor(
    readonly code:
      | "console.daemon_offline"
      | "channel.rejected"
      | "channel.protocol_error"
      | "channel.message_too_large",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  toJSON(): ErrorShape {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

/** An advisory reject or close reason, reported under Console's own code (wire 4.1). */
export const channelRejected = (claimed: ErrorShape): ErrorShape => ({
  code: "channel.rejected",
  message: "The channel was refused or closed with an unauthenticated reason.",
  details: { reject: { code: claimed.code, message: claimed.message } },
});

export interface RequestOptions {
  signal?: AbortSignal;
  /** A fixed request id (the outbox resends identical bytes). At most 64 characters. */
  id?: string;
}

/** One live L3 channel to one daemon. */
export interface DaemonTransport {
  readonly state: ConnectionState;
  /** Open the channel. Idempotent while online. Rejects with a TransportError when refused or unreachable. */
  open(options?: { signal?: AbortSignal }): Promise<void>;
  /** Send one request and wait for its result. Rejects with DaemonRequestError or TransportError. */
  request<T extends RequestType>(body: RequestBody<T>, options?: RequestOptions): Promise<ResultDataOf<T>>;
  onPush(listener: (push: Push) => void): () => void;
  onState(listener: (state: ConnectionState) => void): () => void;
  close(): Promise<void>;
}

/** What Console knows to reach a paired daemon. */
export interface DaemonTarget {
  daemonId: string;
  publicKeyB64: string;
  directUrl?: string;
  relayUrl?: string;
  relayToken?: string;
  /** Try this one first (the last that worked). */
  prefer?: "direct" | "relay";
  /** Dial exactly these targets, not the stored record's (verifying a re-pair before it replaces the record). */
  probe?: true;
}

/** The daemon's handshake message 2 (wire 4.2): authenticated by the handshake itself. */
export interface HandshakeResult {
  daemon: DaemonInfo;
  role: PeerRole;
  peer_id: string;
}

/** A completed pair handshake: the daemon is authenticated; Console's first request (`hello`) admits it. */
export interface PairChannel {
  handshake: HandshakeResult;
  transport: DaemonTransport;
  path: "direct" | "relay";
}

/** `hello` and `pair.offer` over the daemon's local socket with the owner token (DESIGN 4.5). */
export interface LocalDaemonAccess {
  /**
   * The daemon's own Direct URL, from `<daemon home>/daemon.json` (what `viewport-daemon status` reads): `null` when
   * the daemon runs with Direct off, `undefined` when it could not be read.
   */
  directUrl?: string | null;
  /** The daemon id `daemon.json` names, to check it belongs to the daemon that answers. */
  daemonId?: string;
  hello(): Promise<ResultDataOf<"hello">>;
  /** `console_home`: Console's realpath, for daemons that add it to their deny roots (others drop the field). */
  offer(body: Omit<RequestBody<"pair.offer">, "type"> & { console_home?: string }): Promise<ResultDataOf<"pair.offer">>;
  close(): Promise<void>;
}

/** The network: dial paired daemons and run pair handshakes. */
export interface DaemonNetwork {
  /** A session-mode transport for a paired daemon. Does not dial until `open()`. */
  connect(target: DaemonTarget, identity: ConsoleIdentity): DaemonTransport;
  /** Run the pair handshake for `link` on one target. Rejects with TransportError (refusals are advisory). */
  pair(
    link: PairLink,
    options: { identity: ConsoleIdentity; name: string; target: "direct" | "relay"; signal?: AbortSignal },
  ): Promise<PairChannel>;
  /** The daemon running as this OS user, when there is one (DESIGN 4.5). */
  local?(): Promise<LocalDaemonAccess | undefined>;
}
