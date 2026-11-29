import os from "node:os";
import path from "node:path";
import {
  type ConnectionState as ClientState,
  connect as clientConnect,
  pair as clientPair,
  type DaemonClient,
  directTransport,
  type PairedDaemon,
  type PairedDaemonStore,
  relayTransport,
  type TransportFactory,
} from "@viewportai/daemon/client";
import {
  type ErrorShape,
  PROTOCOL_ID,
  type Push,
  parseServerMessage,
  type RequestType,
  ResultData,
  type ResultDataOf,
} from "@viewportai/daemon/protocol";
import WebSocket from "ws";
import { ConsoleError } from "../errors.js";
import { daemonIdOf } from "../pairing/keys.js";
import { readPrivateFile } from "../store/home.js";
import type { ConsoleIdentity } from "../store/identity.js";
import { Emitter } from "../util/emitter.js";
import { assertDialable, type Lookup } from "./ssrf.js";
import {
  type ConnectionState,
  channelRejected,
  type DaemonNetwork,
  DaemonRequestError,
  type DaemonTarget,
  type DaemonTransport,
  type LocalDaemonAccess,
  type RequestBody,
  type RequestOptions,
  TransportError,
} from "./transport.js";

/**
 * The real network: `@viewportai/daemon/client` (Noise over Direct; Relay when the daemon ships `connectRelay`) and
 * the daemon's local Unix socket for local pairing (DESIGN 4.5). Console implements no crypto here.
 */
export interface ClientNetworkOptions {
  /** Console's daemons table as the client's `PairedDaemonStore` (C1). */
  store: PairedDaemonStore;
  /** Sent in handshake message 1. */
  client?: { name: string; version: string };
  /** The daemon home of the daemon running as this OS user. Default `VIEWPORT_HOME`, else `~/.viewport/daemon`. */
  daemonHome?: string;
  /** SSRF guard resolver (DESIGN 4.2). */
  lookup?: Lookup;
  /**
   * How long a direct pairing attempt may take to reach the daemon (the WebSocket open) before Console aborts it and
   * tries the relay (DESIGN 4.2). It never covers the operator: under `pair --confirm` the daemon holds the first
   * message until a person decides. Default 3000.
   */
  directBudgetMs?: number;
  /** After the target is reached, how long the Noise handshake may take before the attempt is unreachable. Default 10000. */
  handshakeBudgetMs?: number;
}

const unreachable = (target: "direct" | "relay", why: string) =>
  new TransportError("console.daemon_offline", `The daemon's ${target} address is unreachable: ${why}.`, {
    reason: "unreachable",
    target,
  });

const toTransportError = (error: unknown): Error => {
  const e = error as { code?: unknown; message?: unknown; details?: Record<string, unknown> };
  if (typeof e?.code !== "string") return error as Error;
  if (e.code === "channel.rejected") {
    const claimed = (e.details?.reject as ErrorShape | undefined) ?? { code: "unknown", message: String(e.message) };
    const shape = channelRejected(claimed);
    return new TransportError("channel.rejected", shape.message, shape.details);
  }
  if (e.code.startsWith("channel.") || e.code === "daemon.crypto_unsupported")
    return new TransportError("console.daemon_offline", String(e.message), { cause_code: e.code });
  return new DaemonRequestError({
    code: e.code,
    message: String(e.message),
    ...(e.details ? { details: e.details } : {}),
  });
};

/** A `DaemonTransport` over one `DaemonClient` at a time (each `open()` is a fresh handshake). */
export class ClientTransport implements DaemonTransport {
  #state: ConnectionState = { status: "offline" };
  #client: DaemonClient | undefined;
  readonly #events = new Emitter<{ push: Push; state: ConnectionState }>();

  constructor(
    private readonly dial: (onState: (s: ClientState) => void, signal?: AbortSignal) => Promise<DaemonClient>,
  ) {}

  /**
   * Wrap a client that is already connected (the result of `pair()`). Later opens dial with `redial` (session mode),
   * never the spent pairing channel.
   */
  static of(
    client: DaemonClient,
    redial: (onState: (s: ClientState) => void, signal?: AbortSignal) => Promise<DaemonClient> = async () => {
      throw new TransportError("console.daemon_offline", "This channel cannot be reopened.");
    },
  ): ClientTransport {
    const transport = new ClientTransport(redial);
    transport.#attach(client);
    return transport;
  }

  get state(): ConnectionState {
    return this.#state;
  }

  #setState(state: ConnectionState): void {
    this.#state = state;
    this.#events.emit("state", state);
  }

  #attach(client: DaemonClient): void {
    this.#client = client;
    client.onPush((push) => {
      if (this.#client === client) this.#events.emit("push", push);
    });
    void client.closed.then((reason) => {
      if (this.#client !== client) return;
      this.#client = undefined;
      this.#setState(reason ? { status: "offline", reason: channelRejected(reason) } : { status: "offline" });
    });
    this.#setState({ status: "online", path: client.via });
  }

  async open(options: { signal?: AbortSignal } = {}): Promise<void> {
    if (this.#client && this.#state.status === "online") return;
    this.#setState({ status: "connecting" });
    let client: DaemonClient;
    try {
      client = await this.dial((s) => {
        // A refusal before the handshake is advisory (wire 4.1): reported under Console's own code.
        if (s.status === "refused")
          this.#setState({ status: "refused", reason: channelRejected({ code: s.code, message: s.message }) });
      }, options.signal);
    } catch (error) {
      const mapped = toTransportError(error);
      if (!(this.#state.status === "refused"))
        this.#setState(
          mapped instanceof TransportError && mapped.code === "channel.rejected"
            ? { status: "refused", reason: mapped.toJSON() }
            : { status: "offline" },
        );
      throw mapped;
    }
    this.#attach(client);
  }

  async request<T extends RequestType>(body: RequestBody<T>, options: RequestOptions = {}): Promise<ResultDataOf<T>> {
    const client = this.#client;
    if (!client) throw new TransportError("console.daemon_offline", "The channel to the daemon is not open.");
    const { type, ...fields } = body as RequestBody<T> & { type: T };
    const pending = client.request(type, fields as never);
    try {
      if (!options.signal) return await pending;
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          if (options.signal!.aborted) reject(options.signal!.reason);
          options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
        }),
      ]);
    } catch (error) {
      throw toTransportError(error);
    }
  }

  onPush(listener: (push: Push) => void): () => void {
    return this.#events.on("push", listener);
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    return this.#events.on("state", listener);
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    client?.close();
    this.#setState({ status: "offline" });
  }
}

/** Direct, then the relay (wire 6.2, hub = daemon_id), with the last target that worked first (DESIGN 4.6). */
const transportsFor =
  (daemonId: string, prefer?: "direct" | "relay"): TransportFactory =>
  (record) => {
    const direct = record.direct_url ? [directTransport(record.direct_url, { WebSocket: WebSocket as never })] : [];
    const relay = record.relay_url
      ? [
          relayTransport(record.relay_url, daemonId, {
            WebSocket: WebSocket as never,
            ...(record.relay_token ? { token: record.relay_token } : {}),
          }),
        ]
      : [];
    return prefer === "relay" ? [...relay, ...direct] : [...direct, ...relay];
  };

/** `record` without the targets the SSRF guard refuses; throws `console.pair_target_forbidden` when none is left. */
async function dialableRecord(record: PairedDaemon, lookup?: Lookup): Promise<PairedDaemon> {
  const ok = async (url: string | undefined) =>
    url !== undefined &&
    (await assertDialable(url, lookup).then(
      () => true,
      () => false,
    ));
  const direct = await ok(record.direct_url);
  const relay = await ok(record.relay_url);
  if (!direct && !relay)
    throw new ConsoleError("console.pair_target_forbidden", "Console will not dial this daemon's addresses.", {
      details: { daemon_id: record.daemon_id },
    });
  const { direct_url, relay_url, relay_token, ...rest } = record;
  return {
    ...rest,
    ...(direct ? { direct_url } : {}),
    ...(relay ? { relay_url, ...(relay_token ? { relay_token } : {}) } : {}),
  };
}

export function clientNetwork(options: ClientNetworkOptions): DaemonNetwork {
  const client = options.client ?? { name: "viewport-console", version: "0.0.0" };
  const dialer =
    (daemonId: string, identity: ConsoleIdentity, prefer?: "direct" | "relay", override?: PairedDaemon) =>
    async (onState: (s: ClientState) => void, signal?: AbortSignal) => {
      // Every dial checks its targets against the SSRF guard, stored records and probes alike (DESIGN 4.2): a
      // forbidden target is dropped, and with none left the dial fails as forbidden.
      const record = override ?? (await options.store.get(daemonId));
      const allowed = record ? await dialableRecord(record, options.lookup) : undefined;
      return clientConnect(allowed ?? daemonId, {
        identity,
        store: options.store,
        client,
        onState,
        transports: transportsFor(daemonId, prefer),
        ...(signal ? { signal } : {}),
      });
    };
  return {
    connect(target: DaemonTarget, identity: ConsoleIdentity): DaemonTransport {
      const record: PairedDaemon | undefined = target.probe
        ? {
            daemon_id: target.daemonId,
            public_key_b64: target.publicKeyB64,
            role: "viewer",
            ...(target.directUrl ? { direct_url: target.directUrl } : {}),
            ...(target.relayUrl ? { relay_url: target.relayUrl } : {}),
            ...(target.relayToken ? { relay_token: target.relayToken } : {}),
          }
        : undefined;
      return new ClientTransport(dialer(target.daemonId, identity, target.prefer, record));
    },

    async pair(link, o) {
      const url = o.target === "direct" ? link.directUrl : link.relayUrl;
      if (!url) throw new TransportError("console.daemon_offline", `The link has no ${o.target} target.`);
      await assertDialable(url, options.lookup);
      const daemonId = await daemonIdOf(link.daemonPublicKey);
      const transport =
        o.target === "direct"
          ? directTransport(url, { WebSocket: WebSocket as never })
          : relayTransport(url, daemonId, {
              WebSocket: WebSocket as never,
              ...(link.relayToken ? { token: link.relayToken } : {}),
            });
      // Direct gets a fixed budget to reach the daemon and is aborted before the relay is tried, so two handshakes
      // never race (4.2). The budget stops at the WebSocket open; the handshake has its own; the first message,
      // which `pair --confirm` holds for the operator, has none (the daemon times its own prompt out).
      const budget = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (ms: number, why: string) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => budget.abort(unreachable(o.target, why)), ms);
      };
      const disarm = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      };
      const reach = options.directBudgetMs ?? 3000;
      const handshake = options.handshakeBudgetMs ?? 10_000;
      if (o.target === "direct") arm(reach, `no answer within ${reach} ms`);
      const watched: typeof transport = {
        kind: transport.kind,
        async open(openSignal) {
          const pipe = await transport.open(openSignal);
          if (o.target !== "direct") return pipe;
          arm(handshake, `no handshake within ${handshake} ms`);
          let first = true;
          return {
            send: (m) => pipe.send(m),
            close: (r) => pipe.close(r),
            get closed() {
              return pipe.closed;
            },
            get closeReason() {
              return pipe.closeReason;
            },
            async receive() {
              const frame = await pipe.receive();
              // Handshake message 2 arrived: the daemon is there. What follows may wait for the operator.
              if (first && frame !== undefined) {
                first = false;
                disarm();
              }
              return frame;
            },
          };
        },
      };
      const signal = o.signal ? AbortSignal.any([o.signal, budget.signal]) : budget.signal;
      try {
        const paired = await clientPair(link.text, {
          identity: o.identity,
          store: options.store,
          client,
          name: o.name,
          signal,
          transports: () => [watched],
        });
        return {
          handshake: { daemon: paired.daemon, role: paired.role as "viewer" | "controller", peer_id: paired.peerId },
          transport: ClientTransport.of(paired, dialer(daemonId, o.identity, paired.via)),
          path: paired.via,
        };
      } catch (error) {
        if (budget.signal.aborted) throw budget.signal.reason;
        if ((error as { code?: unknown }).code === "daemon.pair_target_unreachable")
          throw unreachable(o.target, (error as Error).message);
        throw toTransportError(error);
      } finally {
        disarm();
      }
    },

    async local() {
      const home = localDaemonHome(options.daemonHome);
      let token: string | undefined;
      try {
        token = readPrivateFile(path.join(home, "token"))?.trim();
      } catch {
        return undefined; // refused: not 0600 or not ours (DESIGN 4.5 step 1)
      }
      if (!token) return undefined;
      const access = await localSocket(path.join(home, "daemon.sock"), token);
      if (!access) return undefined;
      const state = readDaemonState(home);
      return {
        ...access,
        ...(state.directUrl !== undefined ? { directUrl: state.directUrl } : {}),
        ...(state.daemonId ? { daemonId: state.daemonId } : {}),
      };
    },
  };
}

/** The daemon home of the daemon running as this OS user: the option, else `VIEWPORT_HOME`, else ~/.viewport/daemon. */
export const localDaemonHome = (option?: string): string =>
  option ?? process.env.VIEWPORT_HOME ?? path.join(os.homedir(), ".viewport", "daemon");

/**
 * What `<home>/daemon.json` says: the Direct URL (a string, `null` for Direct off, undefined when unreadable) and
 * the daemon id, so the caller can check the file belongs to the daemon that answers.
 */
export function readDaemonState(home: string): { directUrl?: string | null; daemonId?: string } {
  try {
    const text = readPrivateFile(path.join(home, "daemon.json"));
    if (text === undefined) return {};
    const state = JSON.parse(text) as { direct_url?: unknown; daemon_id?: unknown };
    return {
      ...(typeof state.direct_url === "string" || state.direct_url === null ? { directUrl: state.direct_url } : {}),
      ...(typeof state.daemon_id === "string" ? { daemonId: state.daemon_id } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * The daemon's local socket (wire 1): L3 as WebSocket text frames over a Unix domain socket, bearer token, no
 * `Origin`. Every result is validated with the daemon's schemas.
 */
export async function localSocket(socketPath: string, token: string): Promise<LocalDaemonAccess | undefined> {
  const ws = new WebSocket(`ws+unix:${socketPath}:/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
  const opened = await new Promise<boolean>((resolve) => {
    ws.once("open", () => resolve(true));
    ws.once("error", () => resolve(false));
  });
  if (!opened) return undefined;
  const pending = new Map<string, { type: RequestType; resolve(v: unknown): void; reject(e: unknown): void }>();
  let next = 0;
  ws.on("message", (data) => {
    const parsed = parseServerMessage(data.toString());
    if (!parsed.ok || parsed.value?.type !== "result") return;
    const result = parsed.value;
    const waiter = pending.get(result.id);
    if (!waiter) return;
    pending.delete(result.id);
    if (!result.ok) {
      waiter.reject(new DaemonRequestError(result.error));
      return;
    }
    const data_ = ResultData[waiter.type].safeParse(result.data);
    if (data_.success) waiter.resolve(data_.data);
    else
      waiter.reject(
        new TransportError("channel.protocol_error", `The ${waiter.type} result does not match the schema.`),
      );
  });
  ws.on("close", () => {
    for (const waiter of pending.values())
      waiter.reject(new TransportError("console.daemon_offline", "The local socket closed."));
    pending.clear();
  });
  const request = <T extends RequestType>(body: Record<string, unknown> & { type: T }): Promise<ResultDataOf<T>> =>
    new Promise((resolve, reject) => {
      const id = `l${++next}`;
      pending.set(id, { type: body.type, resolve: resolve as (v: unknown) => void, reject });
      const { type, ...rest } = body;
      ws.send(JSON.stringify({ type, id, ...rest }));
    });
  return {
    hello: () =>
      request({ type: "hello", protocols: [PROTOCOL_ID], client: { name: "viewport-console", version: "0.0.0" } }),
    offer: (body) => request({ type: "pair.offer", ...body }),
    close: async () => {
      ws.close();
    },
  };
}
