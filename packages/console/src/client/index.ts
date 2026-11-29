/**
 * `@viewportai/console/client`: the typed client of the Console HTTP API (DESIGN 1.4, 12). Browser-safe: `fetch`
 * and `WebSocket` only. The web UI, the CLI, examples and scripts all use it.
 *
 *   const vc = await connect();          // VIEWPORT_CONSOLE_URL + VIEWPORT_CONSOLE_TOKEN
 *   for await (const item of vc.inbox.watch()) console.log(item.source.name, item.action.tool_name);
 */
import type { EventRecord, SessionInfo } from "@viewportai/daemon/protocol";
import type { Approval } from "@viewportai/hitl";
import type { TokenRecord, UserRecord } from "../auth/auth.js";
import type { AnswerResult, InboxItem, InboxStatus } from "../inbox/item.js";
import type { PairingPreview } from "../pairing/link.js";
import type { VerifyView } from "../sources/receipt-sources.js";
import type { RunSummary, RunView } from "../trajectories/store.js";

export type { Approval as HitlApproval } from "@viewportai/hitl";
export type { TokenRecord, UserRecord } from "../auth/auth.js";
export { Presence, type PresenceState, type SeqRange } from "../cache/presence.js";
export type { AnswerResult, InboxItem, InboxStatus } from "../inbox/item.js";
export type { PairingPreview } from "../pairing/link.js";
export type { ChainVerify, VerifyView } from "../sources/receipt-sources.js";
export type { RunStatus, RunSummary, RunView } from "../trajectories/store.js";

/** A run as `runs.list` returns it: the store's summary plus the source it came from. */
export type RunListItem = RunSummary & { source_id: string };

/** `inbox.query()`: the items plus pending counts per source and each daemon's measured clock skew. */
export interface InboxPage {
  items: ClientInboxItem[];
  /** Pending items per source id. */
  counts: Record<string, number>;
  /** Per daemon id: the daemon's clock minus Console's, in ms (DESIGN 4.6). */
  clock_skew_ms: Record<string, number>;
  /** Pass back as `after` for the next page; null on the last one. */
  next: string | null;
}

/** A page of receipts: pass `next` back as `after` for the following page (null on the last). */
export interface ReceiptPage {
  receipts: Receipt[];
  next: string | null;
}

/** `session()`: never a 401. */
export interface ConsoleSession {
  signed_in: boolean;
  auth_mode: "local" | "tailscale" | "cloudflare-access" | "header";
  me?: Me;
}

/** An API error: `{ code, message, details? }` with the HTTP status. */
export class ConsoleApiError extends Error {
  override readonly name = "ConsoleApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type SessionView = SessionInfo & { daemon_id: string };
export type ConnectionState =
  | { status: "connecting" }
  | { status: "online"; path: string }
  | { status: "offline"; reason?: { code: string; message: string; details?: Record<string, unknown> } }
  | { status: "refused"; reason: { code: string; message: string; details?: Record<string, unknown> } };

export interface DaemonView {
  daemon_id: string;
  name: string | null;
  name_from_daemon: string | null;
  role: "viewer" | "controller";
  peer_id: string;
  targets: { direct: string | null; relay: string | null };
  paired_at: string;
  /** While online, `last_seen_at` is the current time. */
  last_seen_at: string | null;
  /** Whether Console holds a live channel to the daemon now. */
  online: boolean;
  protocol: string | null;
  version: string | null;
  child_isolation: "home" | "none" | null;
  send_actor: boolean;
  connection: ConnectionState;
  runners: { name: string; available: boolean; reason?: string; capabilities: Record<string, boolean> }[];
  clock_skew_ms: number;
  quota: { over: boolean; reason?: string };
}

export interface CacheCursor {
  contiguous_through: number;
  holes: [number, number][];
  latest_seq: number;
  compacted: number;
  output_cached: boolean;
}

export interface SourceView {
  id: string;
  kind: "evals" | "receipts" | "hitl" | "hitl_store" | "trajectories";
  name: string;
  config: Record<string, unknown>;
  created_at: string | null;
}

export interface Receipt {
  id: string;
  seq: number;
  at: string;
  kind: string;
  prev_digest: string | null;
  entry_digest: string;
  [key: string]: unknown;
}

export interface Me {
  id: string;
  kind: "user" | "token";
  by: string;
  role: "viewer" | "controller" | "admin";
  scopes: ("read" | "control" | "approve" | "admin")[];
  tenants: string[] | null;
  auth_mode: string;
  console: { peer_id: string; fingerprint: string[] };
}

/** An inbox item with its answers bound: the client fills `digest` from the item, callers never pass it. */
export interface ClientInboxItem extends InboxItem {
  /**
   * `acknowledgeHidden`: the approver accepts that some values were hidden from them (`hidden.count > 0`); Console
   * refuses such an approval without it (409 `console.not_answerable`, `details.blocked: "hidden_unacknowledged"`).
   */
  approve(options?: { reason?: string; editedArgs?: unknown; acknowledgeHidden?: boolean }): Promise<AnswerResult>;
  deny(options?: { reason?: string; message?: string }): Promise<AnswerResult>;
}

export interface ConnectOptions {
  /** Default `VIEWPORT_CONSOLE_URL`, else `http://127.0.0.1:7071`. */
  url?: string;
  /** A named token (`vct_...`) or a session (`vcs_...`). Default `VIEWPORT_CONSOLE_TOKEN`. */
  token?: string;
  fetch?: typeof fetch;
  WebSocket?: new (url: string) => WebSocket;
}

type Query = Record<string, string | number | boolean | undefined | null>;

const env = (key: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[key];

const randomId = (): string => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

/** A live message from `/api/v1/live` (DESIGN 5.2). */
export type LiveMessage =
  | {
      type: "result";
      id?: string;
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string; message: string };
    }
  | ({ type: "event"; daemon_id: string } & EventRecord)
  | { type: "session.updated"; daemon_id: string; session: SessionInfo }
  | { type: "session.lagged"; daemon_id: string; session_id: string; skipped_from_seq: number; resume_from_seq: number }
  | { type: "inbox.updated"; item: InboxItem }
  | { type: "daemon.updated"; daemon: DaemonView };

export interface LiveSubscription extends AsyncIterable<LiveMessage> {
  readonly id: string;
  close(): void;
}

export interface LiveOptions {
  /** Called once when the socket closes, for any reason (the UI reconnects and resubscribes). */
  onClose?: (event: { code: number; reason: string }) => void;
}

/** Which subscriptions a pushed message belongs to (DESIGN 5.2). */
type LiveTopic =
  | { topic: "session"; daemon_id: string; session_id: string; after_seq?: number }
  | { topic: "inbox"; tenant?: string }
  | { topic: "daemons" };

/** Whether a pushed (non-result) message belongs to a subscription's topic. */
export function liveMessageMatches(topic: LiveTopic, message: LiveMessage): boolean {
  switch (message.type) {
    case "result":
      return false;
    case "inbox.updated":
      return topic.topic === "inbox" && (topic.tenant === undefined || topic.tenant === message.item.tenant);
    case "daemon.updated":
      return topic.topic === "daemons";
    case "session.updated":
      return (
        topic.topic === "daemons" ||
        (topic.topic === "session" && topic.daemon_id === message.daemon_id && topic.session_id === message.session.id)
      );
    case "event":
    case "session.lagged":
      return (
        topic.topic === "session" && topic.daemon_id === message.daemon_id && topic.session_id === message.session_id
      );
    default:
      return true;
  }
}

export interface LiveClient {
  subscribe(topic: LiveTopic): Promise<LiveSubscription>;
  close(): void;
}

export class ConsoleClient {
  readonly url: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #WebSocket: (new (url: string) => WebSocket) | undefined;

  constructor(options: ConnectOptions = {}) {
    this.url = (options.url ?? env("VIEWPORT_CONSOLE_URL") ?? "http://127.0.0.1:7071").replace(/\/+$/, "");
    this.#token = options.token ?? env("VIEWPORT_CONSOLE_TOKEN");
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#WebSocket = options.WebSocket ?? (globalThis as { WebSocket?: new (url: string) => WebSocket }).WebSocket;
  }

  /** Low-level request: JSON in, JSON out, errors as `ConsoleApiError`. */
  async request<T>(
    method: string,
    path: string,
    options: { body?: unknown; query?: Query; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const response = await this.raw(method, path, options);
    const text = await response.text();
    let data: unknown = {};
    if (text !== "") {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        // A proxy's HTML error page or a truncated body: report the status in plain words, never the body.
        throw new ConsoleApiError(
          response.status,
          response.ok ? "console.invalid_response" : statusCode(response.status),
          response.ok
            ? "Console sent a response that is not JSON."
            : `Console answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""} without a JSON error.`,
        );
      }
    }
    if (!response.ok) {
      const e = (data && typeof data === "object" ? data : {}) as {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
      throw new ConsoleApiError(
        response.status,
        e.code ?? "console.internal",
        e.message ?? response.statusText,
        e.details,
      );
    }
    return data as T;
  }

  /** The raw `Response` (evals files, ranges). */
  async raw(
    method: string,
    path: string,
    options: { body?: unknown; query?: Query; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const query = Object.entries(options.query ?? {}).filter(([, v]) => v !== undefined && v !== null);
    const qs = query.length ? `?${new URLSearchParams(query.map(([k, v]) => [k, String(v)])).toString()}` : "";
    const headers: Record<string, string> = { accept: "application/json", ...(options.headers ?? {}) };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    return this.#fetch(`${this.url}${path}${qs}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  me(): Promise<Me> {
    return this.request("GET", "/api/v1/me");
  }

  /** Whether this client is signed in, without a 401: the auth mode, and `me` when signed in. */
  session(): Promise<ConsoleSession> {
    return this.request("GET", "/api/v1/session");
  }

  /**
   * Local sign-in (DESIGN 3.5): exchange a single-use sign-in token (the `#t=` of a sign-in link) for a bearer
   * session token. The server requires Console's `Origin`; browsers send it, and from Node it is set to `url`.
   */
  static async signIn(
    url: string,
    token: string,
    options: { fetch?: typeof fetch } = {},
  ): Promise<{ session: string; user: { id: string; role: Me["role"] } }> {
    const base = url.replace(/\/+$/, "");
    const anonymous = new ConsoleClient({ url: base, token: "", ...(options.fetch ? { fetch: options.fetch } : {}) });
    return anonymous.request("POST", "/api/v1/login", { body: { token }, headers: { origin: new URL(base).origin } });
  }

  /** End this bearer session (local mode). Named tokens are revoked by an admin instead. */
  logout(): Promise<Record<string, never>> {
    return this.request("POST", "/api/v1/logout");
  }

  // ---- daemons -------------------------------------------------------------------------------------------
  readonly daemons = {
    list: async (): Promise<DaemonView[]> =>
      (await this.request<{ daemons: DaemonView[] }>("GET", "/api/v1/daemons")).daemons,
    get: async (id: string): Promise<DaemonView> =>
      (await this.request<{ daemon: DaemonView }>("GET", `/api/v1/daemons/${enc(id)}`)).daemon,
    /** The confirmation data of DESIGN 4.4, computed on the server from the link (admin). Nothing is dialed. */
    preview: async (link: string): Promise<PairingPreview & { already_paired?: { role: DaemonView["role"] } }> =>
      (
        await this.request<{ preview: PairingPreview & { already_paired?: { role: DaemonView["role"] } } }>(
          "POST",
          "/api/v1/daemons/preview",
          { body: { link } },
        )
      ).preview,
    /**
     * Pair from a link. A daemon that is already paired needs `replace: true` (otherwise 409 `console.conflict`,
     * `details.reason: "already_paired"`): the link's role is known only after pairing and may be lower.
     */
    pair: (link: string, options: { replace?: boolean } = {}) =>
      this.request<{
        daemon: DaemonView;
        daemon_fingerprint: string[];
        console_fingerprint: string[];
        warnings: string[];
      }>("POST", "/api/v1/daemons", { body: { link, ...(options.replace ? { replace: true } : {}) } }),
    /**
     * Pair this machine's daemon. `unprotectedHome: true` pairs even when the daemon does not hide Console's home
     * from its agents (409 `console.home_unprotected` otherwise).
     */
    pairLocal: (options: { unprotectedHome?: boolean } = {}) =>
      this.request<{
        daemon: DaemonView;
        daemon_fingerprint: string[];
        console_fingerprint: string[];
        warnings: string[];
      }>("POST", "/api/v1/daemons", {
        body: { local: true, ...(options.unprotectedHome ? { unprotected_home: true } : {}) },
      }),
    update: async (id: string, patch: { name?: string | null; send_actor?: boolean }) =>
      (await this.request<{ daemon: DaemonView }>("PATCH", `/api/v1/daemons/${enc(id)}`, { body: patch })).daemon,
    remove: (id: string) => this.request<{ left: boolean; command?: string }>("DELETE", `/api/v1/daemons/${enc(id)}`),
  };

  // ---- sessions ------------------------------------------------------------------------------------------
  readonly sessions = {
    list: (query: { daemon_id?: string; status?: string; tenant?: string; before?: string; limit?: number } = {}) =>
      this.request<{ sessions: SessionView[]; more: boolean }>("GET", "/api/v1/sessions", { query }),
    get: (daemonId: string, sessionId: string) =>
      this.request<{ session: SessionView; cursor: CacheCursor }>(
        "GET",
        `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}`,
      ),
    events: (daemonId: string, sessionId: string, query: { after_seq?: number; limit?: number } = {}) =>
      this.request<{ events: EventRecord[]; more: boolean; cursor: CacheCursor }>(
        "GET",
        `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/events`,
        { query },
      ),
    trajectory: (daemonId: string, sessionId: string) =>
      this.request<Record<string, unknown>>(
        "GET",
        `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/trajectory`,
      ),
    /** Start a session. An `idempotency_key` is generated per call unless given, so a retried call starts one. */
    start: async (
      daemonId: string,
      input: {
        runner: string;
        cwd: string;
        prompt?: string;
        command?: string;
        args?: string[];
        name?: string;
        model?: string;
        terminal?: boolean;
        tenant?: string;
        resume?: string;
        idempotency_key?: string;
      },
    ): Promise<SessionView> =>
      (
        await this.request<{ session: SessionView }>("POST", `/api/v1/daemons/${enc(daemonId)}/sessions`, {
          body: { idempotency_key: randomId(), ...input },
        })
      ).session,
    input: (
      daemonId: string,
      sessionId: string,
      input: { text: string } | { data_b64: string },
      requestId = randomId(),
    ) =>
      this.request<Record<string, never>>("POST", `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/input`, {
        body: { ...input, request_id: requestId },
      }),
    resize: (daemonId: string, sessionId: string, cols: number, rows: number) =>
      this.request<Record<string, never>>(
        "POST",
        `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/resize`,
        {
          body: { cols, rows, request_id: randomId() },
        },
      ),
    interrupt: (daemonId: string, sessionId: string) =>
      this.request<Record<string, never>>(
        "POST",
        `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/interrupt`,
        {
          body: { request_id: randomId() },
        },
      ),
    stop: async (daemonId: string, sessionId: string, options: { grace_ms?: number } = {}): Promise<SessionView> =>
      (
        await this.request<{ session: SessionView }>(
          "POST",
          `/api/v1/daemons/${enc(daemonId)}/sessions/${enc(sessionId)}/stop`,
          {
            body: { ...options, request_id: randomId() },
          },
        )
      ).session,
  };

  // ---- inbox ---------------------------------------------------------------------------------------------
  #bind(item: InboxItem): ClientInboxItem {
    return {
      ...item,
      approve: (o = {}) =>
        this.inbox.answer(item.key, {
          answer: "approve",
          digest: item.digest,
          ...(o.reason !== undefined ? { reason: o.reason } : {}),
          ...(o.editedArgs !== undefined ? { edited_args: o.editedArgs } : {}),
          ...(o.acknowledgeHidden ? { acknowledge_hidden: true } : {}),
        }),
      deny: (o = {}) =>
        this.inbox.answer(item.key, {
          answer: "deny",
          digest: item.digest,
          ...(o.reason !== undefined ? { reason: o.reason } : {}),
          ...(o.message !== undefined ? { message: o.message } : {}),
        }),
    };
  }

  readonly inbox = {
    list: async (
      query: { status?: InboxStatus; source_id?: string; tenant?: string } = {},
    ): Promise<ClientInboxItem[]> =>
      (await this.request<{ items: InboxItem[] }>("GET", "/api/v1/inbox", { query })).items.map((i) => this.#bind(i)),
    /** Items with the pending counts per source and each daemon's clock skew (for countdowns, DESIGN 6.4). */
    query: async (
      query: { status?: InboxStatus; source_id?: string; tenant?: string; limit?: number; after?: string } = {},
    ): Promise<InboxPage> => {
      const page = await this.request<{
        items: InboxItem[];
        next?: string | null;
        counts: Record<string, number>;
        clock_skew_ms: Record<string, number>;
      }>("GET", "/api/v1/inbox", { query });
      return {
        items: page.items.map((i) => this.#bind(i)),
        next: page.next ?? null,
        counts: page.counts,
        clock_skew_ms: page.clock_skew_ms,
      };
    },
    /** Bind answers to an item that arrived over the live socket. */
    bind: (item: InboxItem): ClientInboxItem => this.#bind(item),
    get: async (key: string): Promise<ClientInboxItem> =>
      this.#bind((await this.request<{ item: InboxItem }>("GET", `/api/v1/inbox/${enc(key)}`)).item),
    /** The pending item that expires first, or undefined. */
    first: async (query: { source_id?: string; tenant?: string } = {}): Promise<ClientInboxItem | undefined> =>
      (await this.inbox.list({ ...query, status: "pending" })).sort((a, b) =>
        a.expires_at.localeCompare(b.expires_at),
      )[0],
    answer: (
      key: string,
      input: {
        answer: "approve" | "deny";
        digest: string;
        reason?: string;
        message?: string;
        edited_args?: unknown;
        acknowledge_hidden?: boolean;
      },
    ) => this.request<AnswerResult>("POST", `/api/v1/inbox/${enc(key)}/answer`, { body: input }),
    /** Every pending item now, then each new one as it arrives (live). Ends when `signal` aborts. */
    watch: (options: { tenant?: string; signal?: AbortSignal } = {}): AsyncIterable<ClientInboxItem> => {
      const self = this;
      return {
        async *[Symbol.asyncIterator]() {
          const live = await self.live();
          const sub = await live.subscribe({ topic: "inbox", ...(options.tenant ? { tenant: options.tenant } : {}) });
          options.signal?.addEventListener("abort", () => live.close(), { once: true });
          const seen = new Set<string>();
          try {
            for await (const message of sub) {
              const items =
                message.type === "result"
                  ? ((message.data?.items as InboxItem[] | undefined) ?? [])
                  : message.type === "inbox.updated"
                    ? [message.item]
                    : [];
              for (const item of items) {
                if (item.status !== "pending" || seen.has(item.key)) continue;
                seen.add(item.key);
                yield self.#bind(item);
              }
            }
          } finally {
            live.close();
          }
        },
      };
    },
  };

  // ---- sources, receipts, runs ---------------------------------------------------------------------------
  readonly sources = {
    list: async (kind?: SourceView["kind"]): Promise<SourceView[]> =>
      (await this.request<{ sources: SourceView[] }>("GET", "/api/v1/sources", { query: { kind } })).sources,
    add: (input: Record<string, unknown> & { kind: SourceView["kind"] }) =>
      this.request<{ source: SourceView; console_url?: string; webhook?: { url: string; secret: string } }>(
        "POST",
        "/api/v1/sources",
        { body: input },
      ),
    remove: (id: string) => this.request<Record<string, never>>("DELETE", `/api/v1/sources/${enc(id)}`),
    /** New credentials for a HITL source: `console_url` (console protocol) or `webhook` (webhook protocol). */
    rotateSecret: (id: string) =>
      this.request<{ console_url?: string; webhook?: { url: string; secret: string } }>(
        "POST",
        `/api/v1/sources/${enc(id)}/rotate-secret`,
      ),
    /** A results file (DESIGN 7.2). Pass `range` (`bytes=1200-`) to tail a live trajectory. */
    file: (id: string, path: string, options: { range?: string } = {}) =>
      this.raw("GET", `/api/v1/sources/${enc(id)}/files/${path.split("/").map(enc).join("/")}`, {
        ...(options.range ? { headers: { range: options.range } } : {}),
      }),
    /** A `hitl_store` source's approvals, newest first, read-only. `before` is the `next` of the previous page. */
    approvals: (
      id: string,
      query: { tenant?: string; status?: Approval["status"]; before?: string; limit?: number } = {},
    ) =>
      this.request<{ approvals: Approval[]; next: string | null }>("GET", `/api/v1/sources/${enc(id)}/approvals`, {
        query,
      }),
    receipts: async (
      id: string,
      query: {
        kind?: string;
        approval_id?: string;
        by?: string;
        after_seq?: number;
        limit?: number;
        tenant?: string;
      } = {},
    ) => (await this.sources.receiptsPage(id, query)).receipts,
    /** A page of receipts with its `next` cursor (pass it back as `after`). */
    receiptsPage: async (
      id: string,
      query: {
        kind?: string;
        approval_id?: string;
        by?: string;
        after_seq?: number;
        after?: string;
        limit?: number;
        tenant?: string;
      } = {},
    ): Promise<ReceiptPage> => {
      const page = await this.request<{ receipts: Receipt[]; next?: string | null }>(
        "GET",
        `/api/v1/sources/${enc(id)}/receipts`,
        { query },
      );
      return { receipts: page.receipts, next: page.next ?? null };
    },
    /** Verify every visible chain of a source (one per tenant, plus the default), or one tenant's. */
    verify: (id: string, query: { tenant?: string } = {}) =>
      this.request<VerifyView>("GET", `/api/v1/sources/${enc(id)}/verify`, { query }),
  };

  readonly receipts = {
    /** Console's own chain. */
    list: (
      query: {
        kind?: string;
        approval_id?: string;
        by?: string;
        after_seq?: number;
        limit?: number;
        tenant?: string;
      } = {},
    ) => this.sources.receipts("console", query),
    verify: () => this.sources.verify("console"),
    anchor: async () =>
      (
        await this.request<{ anchor: { seq: number; digest: string; at: string } | null }>(
          "POST",
          "/api/v1/receipts/anchor",
        )
      ).anchor,
  };

  readonly runs = {
    list: async (
      query: { source_id?: string; tenant?: string; status?: string; before?: string; limit?: number } = {},
    ): Promise<RunListItem[]> => (await this.request<{ runs: RunListItem[] }>("GET", "/api/v1/runs", { query })).runs,
    /** One stitched run. A trajectory id may exist under several tenants: `tenant` picks one. */
    get: async (sourceId: string, trajectoryId: string, query: { tenant?: string } = {}): Promise<RunView> =>
      (await this.request<{ run: RunView }>("GET", `/api/v1/runs/${enc(sourceId)}/${enc(trajectoryId)}`, { query }))
        .run,
  };

  // ---- admin ---------------------------------------------------------------------------------------------
  readonly tokens = {
    list: async (): Promise<TokenRecord[]> =>
      (await this.request<{ tokens: TokenRecord[] }>("GET", "/api/v1/tokens")).tokens,
    create: (name: string, scopes: ("read" | "control" | "approve" | "admin")[], tenants?: string[]) =>
      this.request<{ token: string; record: TokenRecord }>("POST", "/api/v1/tokens", {
        body: { name, scopes, ...(tenants ? { tenants } : {}) },
      }),
    revoke: (name: string) => this.request<Record<string, never>>("DELETE", `/api/v1/tokens/${enc(name)}`),
  };

  readonly users = {
    list: async (): Promise<UserRecord[]> =>
      (await this.request<{ users: UserRecord[] }>("GET", "/api/v1/users")).users,
    set: (id: string, role: "viewer" | "controller" | "admin", tenants?: string[]) =>
      this.request<{ user: UserRecord }>("PUT", `/api/v1/users/${enc(id)}`, {
        body: { role, ...(tenants ? { tenants } : {}) },
      }),
  };

  /** A one-time sign-in link (admin). */
  async signInLink(): Promise<string> {
    return (await this.request<{ url: string }>("POST", "/api/v1/login/links")).url;
  }

  identity() {
    return this.request<{ peer_id: string; fingerprint: string; storage: string }>("GET", "/api/v1/identity");
  }

  doctor() {
    return this.request<Record<string, unknown>>("GET", "/api/v1/doctor");
  }

  // ---- live ----------------------------------------------------------------------------------------------
  /** One WebSocket to `/api/v1/live`, authenticated with a single-use ticket (DESIGN 3.5, 5.2). */
  async live(options: LiveOptions = {}): Promise<LiveClient> {
    const Ws = this.#WebSocket;
    if (!Ws) throw new ConsoleApiError(0, "console.invalid_request", "No WebSocket implementation is available.");
    const { ticket } = await this.request<{ ticket: string }>("POST", "/api/v1/live/ticket");
    const socket = new Ws(`${this.url.replace(/^http/, "ws")}/api/v1/live?ticket=${encodeURIComponent(ticket)}`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new ConsoleApiError(0, "console.unauthorized", "The live connection was refused.")),
        { once: true },
      );
    });
    const queues = new Map<string, { topic: LiveTopic; push(m: LiveMessage): void; end(): void }>();
    let closed = false;
    // Results go to the subscription that asked; pushes go only to subscriptions whose topic they belong to.
    const routeOf = (m: LiveMessage): string[] => {
      if (m.type === "result") return m.id ? [m.id] : [...queues.keys()];
      return [...queues.entries()].filter(([, q]) => liveMessageMatches(q.topic, m)).map(([id]) => id);
    };
    socket.addEventListener("message", (event) => {
      let message: LiveMessage;
      try {
        message = JSON.parse(String((event as MessageEvent).data)) as LiveMessage;
      } catch {
        return;
      }
      for (const id of routeOf(message)) queues.get(id)?.push(message);
    });
    socket.addEventListener("close", (event) => {
      closed = true;
      for (const q of queues.values()) q.end();
      const e = event as CloseEvent;
      options.onClose?.({ code: typeof e.code === "number" ? e.code : 1006, reason: String(e.reason ?? "") });
    });
    let next = 0;
    return {
      subscribe: async (topic) => {
        const id = `s${++next}`;
        const buffer: LiveMessage[] = [];
        let wake: (() => void) | undefined;
        let ended = closed;
        if (closed) throw new ConsoleApiError(0, "console.invalid_request", "The live connection is closed.");
        queues.set(id, {
          topic,
          push: (m) => {
            buffer.push(m);
            wake?.();
          },
          end: () => {
            ended = true;
            wake?.();
          },
        });
        socket.send(JSON.stringify({ type: "subscribe", id, ...topic }));
        return {
          id,
          close: () => {
            queues.delete(id);
            if (!closed) socket.send(JSON.stringify({ type: "unsubscribe", id }));
          },
          async *[Symbol.asyncIterator]() {
            for (;;) {
              while (buffer.length > 0) yield buffer.shift()!;
              if (ended) return;
              await new Promise<void>((r) => {
                wake = r;
              });
              wake = undefined;
            }
          },
        };
      },
      close: () => {
        closed = true;
        socket.close();
        for (const q of queues.values()) q.end();
      },
    };
  }
}

const enc = encodeURIComponent;

/** A Console error code for a status that arrived without a JSON body. */
function statusCode(status: number): string {
  if (status === 401) return "console.unauthorized";
  if (status === 403) return "console.forbidden";
  if (status === 404) return "console.not_found";
  if (status === 429) return "console.rate_limited";
  if (status === 501) return "console.not_supported";
  return status >= 500 ? "console.unavailable" : "console.invalid_request";
}

/** Connect to a Console (DESIGN 1.4). Checks the credentials with `GET /api/v1/me`. */
export async function connect(options: ConnectOptions = {}): Promise<ConsoleClient> {
  const client = new ConsoleClient(options);
  await client.me();
  return client;
}
