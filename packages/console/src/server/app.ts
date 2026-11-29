import path from "node:path";
import { jsonl } from "@viewportai/core/store";
import { toTrajectory } from "@viewportai/daemon";
import type { EventRecord, SessionEvent } from "@viewportai/daemon/protocol";
import { type Context, Hono } from "hono";
import { CLI_CAPPED_SCOPES, LOCAL_USER } from "../auth/auth.js";
import {
  type ConsoleRole,
  type Principal,
  ROLES,
  requireOnDaemon,
  requireScope,
  requireTenant,
  roleOf,
  roleScopes,
  SCOPES,
  type Scope,
  tenantScope,
} from "../auth/principal.js";
import { isoNow } from "../clock.js";
import type { ConsoleServices } from "../console.js";
import { ConsoleError, isConsoleError, isDaemonRefusal, toConsoleError } from "../errors.js";
import type { InboxStatus } from "../inbox/item.js";
import { cwdReachesRoots, installRoot, installTempRoot, resolveSessionCwd } from "../install-root.js";
import { formatFingerprint, groupFingerprint } from "../pairing/keys.js";
import { serveResultsFile } from "../sources/evals-files.js";
import { CONSOLE_CHAIN } from "../sources/receipt-sources.js";
import type { SourceInput, SourceKind } from "../sources/registry.js";
import { CLI_LINKS_CAPPED, CLI_TOKEN_CAPPED } from "../store/home-guard.js";
import { plaintextSecrets } from "../store/secrets-audit.js";
import { RunSource } from "../trajectories/store.js";
import { utf8Length } from "../util/encoding.js";
import { checkHost, checkOrigin, SECURITY_HEADERS } from "./security.js";
import type { WebFile } from "./web-bundle.js";

type Env = { Variables: { principal: Principal } };

const MAX_BODY_BYTES = 1_000_000;
/** Daemon pages one trajectory request may pull: 20 pages of up to 5,000 events. */
const MAX_TRAJECTORY_PAGES = 20;
const MAX_LOGINS_PER_MINUTE = 10;
const MAX_SESSION_PROBES_PER_MINUTE = 120;
/** Daemon reads one principal may run at once (events, trajectory). */
const MAX_READS_PER_PRINCIPAL = 4;
const REQUEST_ID_TTL_MS = 10 * 60_000;

/** The TCP peer of the request, from `@hono/node-server` bindings or an embedding host's `{ remoteAddress }`. */
export function remoteAddressOf(env: unknown): string | undefined {
  const e = env as { incoming?: { socket?: { remoteAddress?: string } }; remoteAddress?: string } | undefined;
  return e?.incoming?.socket?.remoteAddress ?? e?.remoteAddress;
}

/** The TCP peer's port, from the same bindings (`{ remotePort }` for an embedding host). */
export function remotePortOf(env: unknown): number | undefined {
  const e = env as { incoming?: { socket?: { remotePort?: number } }; remotePort?: number } | undefined;
  const port = e?.incoming?.socket?.remotePort ?? e?.remotePort;
  return typeof port === "number" && Number.isInteger(port) && port > 0 ? port : undefined;
}

/**
 * The connection as a proxy proof sees it: headers, peer address and port. `trustedLocal` is set only by code in this
 * process that passes `{ trustedLocal: true }` as the fetch bindings (the CLI that opened the home itself); a network
 * request can never set it.
 */
const proxyRequest = (c: Context<Env>) => ({
  headers: c.req.raw.headers,
  remoteAddress: remoteAddressOf(c.env),
  remotePort: remotePortOf(c.env),
  trustedLocal: (c.env as { trustedLocal?: unknown } | undefined)?.trustedLocal === true,
});

const errorResponse = (error: unknown): Response => {
  const e = toConsoleError(error);
  return new Response(JSON.stringify(e.toJSON()), {
    status: e.status,
    headers: { "content-type": "application/json", ...SECURITY_HEADERS, "cache-control": "no-store" },
  });
};

async function body<T>(c: Context<Env>): Promise<T> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\b/i.test(type))
    throw new ConsoleError("console.unsupported_media_type", "Bodies are JSON (Content-Type: application/json).");
  const text = await c.req.text();
  if (utf8Length(text) > MAX_BODY_BYTES) throw new ConsoleError("console.payload_too_large", "The body is too large.");
  try {
    const value = JSON.parse(text === "" ? "{}" : text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as T;
  } catch {
    throw new ConsoleError("console.invalid_request", "The body is not a JSON object.");
  }
}

const int = (value: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConsoleError("console.invalid_request", `Expected an integer, got ${value}.`);
  return n;
};

/**
 * The Console HTTP API (DESIGN 12): JSON, snake_case, errors `{ code, message, details? }`, versioned under
 * `/api/v1`, Fetch-native (`app.fetch`). Every list takes `tenant`; tenant-scoped principals get only their tenants.
 */
export function createApp(s: ConsoleServices): Hono<Env> {
  const app = new Hono<Env>();

  // A capped CLI token refused something beyond reading: say why and what to do instead of a bare "needs admin".
  app.onError((error, c) =>
    errorResponse(
      c.get("principal")?.cliCapped && isConsoleError(error, "console.forbidden")
        ? new ConsoleError("console.forbidden", CLI_TOKEN_CAPPED, {
            details: { ...(error as ConsoleError).details, reason: "cli_token_capped" },
          })
        : error,
    ),
  );
  app.notFound((c) => {
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/hooks/"))
      return errorResponse(new ConsoleError("console.not_found", "No such route."));
    return serveWeb(s, c.req.path);
  });

  // Security headers on every response; Host on every request (DNS rebinding, DESIGN 11 row 6).
  app.use("*", async (c, next) => {
    checkHost(c.req.header("host") ?? new URL(c.req.url).host, s.origins);
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!c.res.headers.has(k)) c.res.headers.set(k, v);
    if (c.req.path.startsWith("/api/")) c.res.headers.set("cache-control", "no-store");
  });

  // The run id lets `viewport-console down` prove the server.json it read belongs to the process it would signal.
  app.get("/health", (c) => c.json({ ok: true }, 200, { "x-viewport-console-run": s.runId }));

  // ---- HITL hooks: signed, no session auth (DESIGN 6.1) ----------------------------------------------------
  app.post("/hooks/hitl/:source_id", (c) => s.hooks.receive(c.req.param("source_id"), c.req.raw));
  app.get("/hooks/hitl/:source_id/approvals/:approval_id", (c) =>
    s.hooks.status(c.req.param("source_id"), c.req.param("approval_id"), c.req.raw),
  );

  // ---- local sign-in (DESIGN 3.5): needs Console's Origin, no bearer ------------------------------------------
  /**
   * Failed sign-in attempts per peer address per minute. A valid link always signs in,
   * so a local process cannot lock the owner out by failing on purpose. Past the limit, failures answer 429 instead
   * of 401: guessing a 256-bit, single-use, 10-minute token is not feasible, so the limit's job is to make a
   * guessing peer visible and slow to learn anything, not to protect entropy.
   */
  const logins = new Map<string, number[]>();
  app.post("/api/v1/login", async (c) => {
    checkOrigin(c.req.raw.headers, s.origins, { requireOrigin: true });
    if (s.auth.mode !== "local") throw new ConsoleError("console.forbidden", "Sign-in links are for local mode.");
    const peer = remoteAddressOf(c.env) ?? "unknown";
    const now = s.clock.now();
    const recent = (logins.get(peer) ?? []).filter((t) => t > now - 60_000);
    if (logins.size > 1000) for (const [k, v] of logins) if (v.every((t) => t <= now - 60_000)) logins.delete(k);
    const { token } = await body<{ token?: string }>(c);
    if (typeof token !== "string") throw new ConsoleError("console.invalid_request", "token is required.");
    const exchanged = await s.auth.exchange(token).catch((error: unknown) => {
      logins.set(peer, [...recent, now]);
      if (recent.length >= MAX_LOGINS_PER_MINUTE) {
        throw new ConsoleError("console.rate_limited", "Too many failed sign-in attempts. Wait a minute.");
      }
      throw error;
    });
    const { session, user } = exchanged;
    return c.json({ session, user: { id: user.id, role: user.role } }, 201);
  });

  /** What `/me` returns for a principal. */
  const meBody = (p: Principal) => ({
    id: p.id,
    kind: p.kind,
    by: p.by,
    role: roleOf(p),
    scopes: [...p.scopes],
    tenants: p.tenants,
    auth_mode: s.auth.mode,
    console: { peer_id: s.identity.peerId, fingerprint: groupFingerprint(s.identity.peerId) },
  });

  /**
   * `GET /api/v1/session`: whether this request is signed in, without a 401 (a signed-out page probing would log a
   * failed request in the browser). Credentials resolve exactly as for `/me`; anything that does not resolve,
   * including a bad bearer or a proxy header without proof, is `signed_in: false`. Host and Origin are checked as
   * everywhere, and signed-out probes are limited per peer address.
   */
  const sessionProbes = new Map<string, number[]>();
  app.get("/api/v1/session", async (c) => {
    checkOrigin(c.req.raw.headers, s.origins);
    const principal = await s.auth.authenticate(proxyRequest(c)).catch(() => undefined);
    // Only signed-out probes are limited, per peer address. Behind a proxy every user shares the proxy's address,
    // so a signed-in user is never counted against it.
    if (!principal) {
      const peer = remoteAddressOf(c.env) ?? "unknown";
      const now = s.clock.now();
      const recent = (sessionProbes.get(peer) ?? []).filter((t) => t > now - 60_000);
      if (recent.length >= MAX_SESSION_PROBES_PER_MINUTE)
        throw new ConsoleError("console.rate_limited", "Too many session checks. Wait a minute.");
      sessionProbes.set(peer, [...recent, now]);
      if (sessionProbes.size > 1000)
        for (const [k, v] of sessionProbes) if (v.every((t) => t <= now - 60_000)) sessionProbes.delete(k);
    }
    return c.json(
      principal
        ? { signed_in: true, auth_mode: s.auth.mode, me: meBody(principal) }
        : { signed_in: false, auth_mode: s.auth.mode },
      200,
      { "cache-control": "no-store" },
    );
  });

  // ---- everything else under /api needs a principal -------------------------------------------------------
  app.use("/api/v1/*", async (c, next) => {
    if (c.req.path === "/api/v1/session") return next();
    checkOrigin(c.req.raw.headers, s.origins);
    const principal = await s.auth.authenticate(proxyRequest(c));
    if (!principal) throw new ConsoleError("console.unauthorized", "Sign in, or send a bearer token.");
    // Every route reads something: a token without `read` may only ask who it is or sign out.
    if (!["/api/v1/me", "/api/v1/logout"].includes(c.req.path)) requireScope(principal, "read");
    c.set("principal", principal);
    await next();
  });

  const who = (c: Context<Env>) => c.get("principal");
  /** Console-wide administration. A tenant-scoped principal never administers: its scope could not be held. */
  const admin = (c: Context<Env>) => {
    requireScope(who(c), "admin");
    unscoped(c);
    return who(c);
  };
  const unscoped = (c: Context<Env>) => {
    if (who(c).tenants !== null)
      throw new ConsoleError("console.forbidden", "Tenant-scoped principals cannot administer Console.");
    return who(c);
  };

  /** Control actions and admin changes go into Console's chain (DESIGN 8.1). */
  const audit = (opId: string, principal: Principal, fields: Record<string, unknown>) =>
    s.chain.append(opId, { kind: "operator_action", by: principal.by, ...fields });

  app.get("/api/v1/me", (c) => c.json(meBody(who(c))));

  app.post("/api/v1/logout", async (c) => {
    const p = who(c);
    if (p.session) await s.auth.signOut(p.session);
    return c.json({});
  });

  app.post("/api/v1/login/links", async (c) => {
    // A sign-in link opens a full admin session, `approve` included: only a principal that already holds
    // `approve`, or the local CLI's own token (approve-equivalent by the same-OS-user boundary), may mint one.
    const p = who(c);
    // The CLI's token in a home not every daemon hides holds only read: its links read too, never more than it.
    if (p.cliCapped) {
      const token = await s.auth.mintSignIn({ scopes: CLI_CAPPED_SCOPES });
      return c.json(
        {
          url: `${s.config.public_url ?? new URL(c.req.url).origin}/login#t=${token}`,
          scopes: CLI_CAPPED_SCOPES,
          warning: s.homeGuard.warning() ?? CLI_LINKS_CAPPED,
        },
        201,
      );
    }
    admin(c);
    if (!p.scopes.has("approve") && !p.localCli)
      throw new ConsoleError("console.forbidden", "Minting a sign-in link needs the approve permission.", {
        details: { needs: "approve" },
      });
    // The CLI token is approve-equivalent only while no local agent can read it. Only the default home is hidden by
    // every daemon on this machine (DESIGN 11 row 1): a home in $VIEWPORT_CONSOLE_HOME, or one this machine's daemon
    // verified, is still readable by agents of a daemon started elsewhere. Its links read only (here, a trusted
    // in-process CLI; over the network the token is capped above).
    const capped = !p.scopes.has("approve") && !s.homeGuard.hiddenFromEveryDaemon();
    const token = await s.auth.mintSignIn(capped ? { scopes: CLI_CAPPED_SCOPES } : {});
    return c.json(
      {
        url: `${s.config.public_url ?? new URL(c.req.url).origin}/login#t=${token}`,
        ...(capped ? { scopes: CLI_CAPPED_SCOPES, warning: s.homeGuard.warning() ?? CLI_LINKS_CAPPED } : {}),
      },
      201,
    );
  });

  app.post("/api/v1/live/ticket", (c) => c.json({ ticket: s.auth.issueTicket(who(c)) }, 201));

  // ---- daemons (DESIGN 4) -------------------------------------------------------------------------------
  app.get("/api/v1/daemons", (c) => c.json({ daemons: s.registry.list().map((r) => s.hub.view(r)) }));

  app.post("/api/v1/daemons/preview", async (c) => {
    admin(c);
    const { link } = await body<{ link?: string }>(c);
    if (typeof link !== "string") throw new ConsoleError("console.invalid_request", "link is required.");
    return c.json({ preview: await s.pairing.preview(link) });
  });

  app.post("/api/v1/daemons", async (c) => {
    const p = admin(c);
    const input = await body<{ link?: string; local?: boolean; replace?: boolean; unprotected_home?: boolean }>(c);
    const result =
      input.local === true
        ? await s.pairing.pairLocal({ allowUnprotectedHome: input.unprotected_home === true })
        : typeof input.link === "string"
          ? await s.pairing.pair(input.link, { replace: input.replace === true })
          : undefined;
    if (!result) throw new ConsoleError("console.invalid_request", "Send { link } or { local: true }.");
    await audit(s.ids.next("op"), p, { action: "pair", daemon_id: result.daemon.daemon_id });
    return c.json(
      {
        daemon: s.hub.view(s.registry.get(result.daemon.daemon_id) ?? result.daemon),
        daemon_fingerprint: result.daemon_fingerprint,
        console_fingerprint: result.console_fingerprint,
        warnings: result.warnings,
      },
      201,
    );
  });

  const daemonRecord = (id: string) => {
    const record = s.registry.get(id);
    if (!record) throw new ConsoleError("console.not_found", `No paired daemon ${id}.`);
    return record;
  };

  app.get("/api/v1/daemons/:daemon_id", (c) => c.json({ daemon: s.hub.view(daemonRecord(c.req.param("daemon_id"))) }));

  app.patch("/api/v1/daemons/:daemon_id", async (c) => {
    const p = admin(c);
    const id = c.req.param("daemon_id");
    daemonRecord(id);
    const input = await body<{ name?: string | null; send_actor?: boolean }>(c);
    if (input.name !== undefined && input.name !== null && (typeof input.name !== "string" || input.name.length > 128))
      throw new ConsoleError("console.invalid_request", "name is at most 128 characters.");
    const record = s.registry.update(id, {
      ...(input.name !== undefined ? { label: input.name } : {}),
      ...(typeof input.send_actor === "boolean" ? { send_actor: input.send_actor } : {}),
    })!;
    await audit(s.ids.next("op"), p, { action: "daemon_update", daemon_id: id });
    return c.json({ daemon: s.hub.view(record) });
  });

  app.delete("/api/v1/daemons/:daemon_id", async (c) => {
    const p = admin(c);
    const id = c.req.param("daemon_id");
    const result = await s.pairing.unpair(id);
    await audit(s.ids.next("op"), p, { action: "unpair", daemon_id: id });
    return c.json(result);
  });

  // ---- sessions (DESIGN 5) ------------------------------------------------------------------------------
  app.get("/api/v1/sessions", (c) => {
    const p = who(c);
    const q = c.req.query();
    const status = q.status ? (q.status.split(",") as never) : undefined;
    const result = s.sessions.list({
      scope: tenantScope(p, q.tenant),
      ...(q.daemon_id ? { daemon_id: q.daemon_id } : {}),
      ...(status ? { status } : {}),
      ...(q.before ? { before: q.before } : {}),
      limit: int(q.limit, 50, 1, 500),
    });
    return c.json(result);
  });

  const sessionFor = (c: Context<Env>) => {
    const daemonId = c.req.param("daemon_id")!;
    const sessionId = c.req.param("session_id")!;
    const session = s.sessions.get(daemonId, sessionId);
    if (!session) throw new ConsoleError("console.not_found", "No such session.");
    requireTenant(who(c), session.tenant, "session");
    return session;
  };

  app.get("/api/v1/daemons/:daemon_id/sessions/:session_id", (c) => {
    const session = sessionFor(c);
    return c.json({ session, cursor: s.cache.cursor(session.daemon_id, session.id) });
  });

  /** Cached events; read through to the daemon when the cache does not hold the range (holes, output off). */
  const readEvents = async (daemonId: string, sessionId: string, afterSeq: number, limit: number) => {
    const cursor = s.cache.cursor(daemonId, sessionId);
    const holdsRange =
      cursor.output_cached && cursor.contiguous_through >= Math.min(cursor.latest_seq, afterSeq + limit);
    if (!holdsRange && s.hub.isOnline(daemonId)) {
      const page = await s.hub.fetchEvents(daemonId, sessionId, afterSeq, limit);
      // Every event from the daemon goes through the same redactor as the cache, whether or not it is cached.
      const events: EventRecord[] = page.events.flatMap((e) => {
        const redacted = s.cache.redact(daemonId, e);
        return redacted ? [redacted] : [];
      });
      return { events, more: page.more, source: "daemon" as const };
    }
    const events = s.cache.read(daemonId, sessionId, { afterSeq, limit });
    return { events, more: events.length === limit, source: "cache" as const };
  };

  const reading = new Map<string, number>();
  /** At most MAX_READS_PER_PRINCIPAL daemon reads per principal at once; one viewer cannot monopolize a daemon. */
  const limited = async <T>(c: Context<Env>, run: () => Promise<T>): Promise<T> => {
    const key = who(c).by;
    const now = reading.get(key) ?? 0;
    if (now >= MAX_READS_PER_PRINCIPAL)
      throw new ConsoleError("console.rate_limited", "Too many daemon reads at once; wait for the others to finish.");
    reading.set(key, now + 1);
    try {
      return await run();
    } finally {
      const left = (reading.get(key) ?? 1) - 1;
      if (left === 0) reading.delete(key);
      else reading.set(key, left);
    }
  };

  app.get("/api/v1/daemons/:daemon_id/sessions/:session_id/events", async (c) => {
    const session = sessionFor(c);
    const q = c.req.query();
    const page = await limited(c, () =>
      readEvents(session.daemon_id, session.id, int(q.after_seq, 0), int(q.limit, 500, 1, 5000)),
    );
    return c.json({ ...page, cursor: s.cache.cursor(session.daemon_id, session.id) });
  });

  app.get("/api/v1/daemons/:daemon_id/sessions/:session_id/trajectory", async (c) =>
    limited(c, async () => {
      const session = sessionFor(c);
      const events: SessionEvent[] = [];
      let after = 0;
      // Bounded: one request pulls at most MAX_TRAJECTORY_PAGES pages from the daemon.
      for (let i = 0; i < MAX_TRAJECTORY_PAGES; i++) {
        const page = await readEvents(session.daemon_id, session.id, after, 5000);
        events.push(...page.events.map((e) => ({ ...e.event, seq: e.seq, at: e.at }) as SessionEvent));
        if (!page.more || page.events.length === 0) break;
        after = page.events.at(-1)!.seq;
      }
      return c.json(toTrajectory(events, { info: session }));
    }),
  );

  /** Client request ids, deduped for 10 minutes per principal (DESIGN 3.7). */
  const once = async <T>(p: Principal, requestId: string | undefined, run: () => Promise<T>): Promise<T> => {
    if (requestId === undefined) return run();
    if (typeof requestId !== "string" || requestId.length > 128)
      throw new ConsoleError("console.invalid_request", "request_id is at most 128 characters.");
    s.db.run("DELETE FROM request_ids WHERE at < ?", s.clock.now() - REQUEST_ID_TTL_MS);
    // Record the request as pending before anything is sent: the insert is atomic, so two concurrent retries
    // cannot both send (DESIGN 3.7).
    const claimed =
      s.db.run(
        "INSERT OR IGNORE INTO request_ids (principal, request_id, result, at) VALUES (?, ?, ?, ?)",
        p.by,
        requestId,
        JSON.stringify({ state: "pending" }),
        s.clock.now(),
      ).changes > 0;
    if (!claimed) {
      const seen = JSON.parse(
        s.db.get<{ result: string }>(
          "SELECT result FROM request_ids WHERE principal = ? AND request_id = ?",
          p.by,
          requestId,
        )!.result,
      ) as { state: "pending" | "unknown" | "done"; result?: T };
      if (seen.state === "done") return seen.result as T;
      throw new ConsoleError(
        "console.conflict",
        seen.state === "pending"
          ? "This request is still being sent."
          : "This request may have reached the daemon. Check the session's events before sending it again with a new request_id.",
        { details: { request_id: requestId, state: seen.state } },
      );
    }
    const record = (value: unknown) =>
      s.db.run(
        "UPDATE request_ids SET result = ? WHERE principal = ? AND request_id = ?",
        JSON.stringify(value),
        p.by,
        requestId,
      );
    try {
      const result = await run();
      record({ state: "done", result });
      return result;
    } catch (error) {
      // The daemon answered with an error: nothing happened, the same request id may be retried. Without an answer
      // (offline, timeout) the outcome is unknown and a retry must not resend blindly.
      // Only a definite "nothing happened" frees the id for a retry: the daemon's own error answer, or the
      // pre-send offline check. Anything else after sending (a lost channel, an internal error) is unknown
      const nothingHappened =
        isConsoleError(error, "console.invalid_request") ||
        isDaemonRefusal(error) ||
        (isConsoleError(error, "console.daemon_offline") && error.details?.transport === undefined);
      if (nothingHappened) s.db.run("DELETE FROM request_ids WHERE principal = ? AND request_id = ?", p.by, requestId);
      else record({ state: "unknown" });
      throw error;
    }
  };

  app.post("/api/v1/daemons/:daemon_id/sessions", async (c) => {
    const p = who(c);
    const daemonId = c.req.param("daemon_id");
    requireOnDaemon(p, "control", daemonRecord(daemonId).role);
    const input = await body<Record<string, unknown>>(c);
    if (typeof input.runner !== "string" || typeof input.cwd !== "string")
      throw new ConsoleError("console.invalid_request", "runner and cwd are required.");
    if (typeof input.idempotency_key !== "string" || input.idempotency_key.length === 0)
      throw new ConsoleError("console.invalid_request", "idempotency_key is required (one per form submit or call).");
    if ("env" in input)
      throw new ConsoleError("console.invalid_request", "env is not accepted: configure secrets on the daemon.");
    const tenant = typeof input.tenant === "string" ? input.tenant : undefined;
    if (p.tenants !== null && (tenant === undefined || !p.tenants.includes(tenant)))
      throw new ConsoleError("console.forbidden", "Start sessions for one of your tenants.");
    // A session whose cwd is, holds or sits inside a folder of code Console runs (its checkout, node_modules, the
    // linked sibling packages) could rewrite what Console runs on its next start: an agent writes anywhere under its
    // cwd. Console cannot always tell a daemon on this machine from one elsewhere (a link-paired or relay-paired
    // daemon, a restart without local pairing), so every cwd that resolves here is checked, whatever the daemon.
    // Resolved once: the real path is what is checked and exactly what the daemon gets, so a symbolic link swapped
    // after the check changes nothing Console sends.
    const cwd = resolveSessionCwd(input.cwd, s.isLocalDaemon(daemonId));
    const reached = cwdReachesRoots(cwd, s.protectedRoots());
    if (reached)
      throw new ConsoleError(
        "console.invalid_request",
        `The session cwd ${input.cwd} is, contains or is inside ${reached}, which holds code Console runs: an agent there could change it. Start the session in a project folder outside it.`,
        { details: { reason: "cwd_reaches_console_install", cwd: input.cwd, protected_root: reached } },
      );
    s.onCwdChecked?.(cwd);
    const pick = [
      "runner",
      "cwd",
      "prompt",
      "command",
      "args",
      "name",
      "model",
      "terminal",
      "cols",
      "rows",
      "idempotency_key",
      "tenant",
      "resume",
    ];
    const fields = { ...Object.fromEntries(Object.entries(input).filter(([k]) => pick.includes(k))), cwd };
    const result = await s.hub.request(daemonId, {
      type: "session.start",
      ...(fields as { runner: string; cwd: string }),
    });
    const started = s.hub.applySession(daemonId, result.session);
    await audit(`start:${daemonId}:${input.idempotency_key}:${p.by}`, p, {
      action: "session_start",
      daemon_id: daemonId,
      session_id: started.id,
      ...(tenant ? { tenant } : {}),
    });
    return c.json({ session: { ...started, daemon_id: daemonId } }, 201);
  });

  app.post("/api/v1/daemons/:daemon_id/sessions/:session_id/:action{input|resize|interrupt|stop}", async (c) => {
    const p = who(c);
    const session = sessionFor(c);
    const record = daemonRecord(session.daemon_id);
    requireOnDaemon(p, "control", record.role);
    const action = c.req.param("action") as "input" | "resize" | "interrupt" | "stop";
    const input = await body<Record<string, unknown>>(c);
    const requestId = typeof input.request_id === "string" ? input.request_id : undefined;
    const base = { session_id: session.id };
    const result = await once(
      p,
      requestId === undefined ? undefined : `${action}:${session.daemon_id}:${session.id}:${requestId}`,
      async () => {
        let data: unknown;
        let extra: Record<string, unknown> = {};
        if (action === "input") {
          const text = typeof input.text === "string" ? input.text : undefined;
          const dataB64 = typeof input.data_b64 === "string" ? input.data_b64 : undefined;
          if ((text === undefined) === (dataB64 === undefined))
            throw new ConsoleError("console.invalid_request", "Send exactly one of text or data_b64.");
          data = await s.hub.request(session.daemon_id, {
            type: "session.input",
            ...base,
            ...(text !== undefined ? { text } : { data_b64: dataB64! }),
          });
          // Input never enters receipts, not even as a digest: a digest of a few keystrokes is easy to reverse, so a
          // password typed into a terminal would leak. Only the byte count is kept (DESIGN 8.1).
          extra = {
            input_bytes: text !== undefined ? utf8Length(text) : Math.floor((dataB64!.length * 3) / 4),
          };
        } else if (action === "resize") {
          data = await s.hub.request(session.daemon_id, {
            type: "session.resize",
            ...base,
            cols: Number(input.cols),
            rows: Number(input.rows),
          });
        } else if (action === "interrupt") {
          data = await s.hub.request(session.daemon_id, { type: "session.interrupt", ...base });
        } else {
          const graceMs = typeof input.grace_ms === "number" ? { grace_ms: input.grace_ms } : {};
          const stopped = await s.hub.request(session.daemon_id, { type: "session.stop", ...base, ...graceMs });
          data = {
            session: { ...s.hub.applySession(session.daemon_id, stopped.session), daemon_id: session.daemon_id },
          };
        }
        if (action !== "resize")
          await audit(requestId ? `${action}:${session.id}:${requestId}:${p.by}` : s.ids.next("op"), p, {
            action: `session_${action}`,
            daemon_id: session.daemon_id,
            session_id: session.id,
            ...(session.tenant ? { tenant: session.tenant } : {}),
            ...extra,
          });
        return data;
      },
    );
    return c.json(result as object);
  });

  // ---- inbox (DESIGN 6) ---------------------------------------------------------------------------------
  app.get("/api/v1/inbox", (c) => {
    const p = who(c);
    const q = c.req.query();
    const page = s.inbox.page(p, {
      ...(q.status ? { status: q.status as InboxStatus } : {}),
      ...(q.source_id ? { source_id: q.source_id } : {}),
      ...(q.tenant ? { tenant: q.tenant } : {}),
      ...(q.after ? { after: q.after } : {}),
      limit: int(q.limit, 500, 1, 2000),
    });
    return c.json({
      items: page.items,
      next: page.next,
      counts: s.inbox.counts(p, q.tenant || undefined),
      clock_skew_ms: Object.fromEntries(s.registry.list().map((r) => [r.daemon_id, s.hub.skew(r.daemon_id)])),
    });
  });

  app.get("/api/v1/inbox/:key", (c) => c.json({ item: s.inbox.get(c.req.param("key"), who(c)) }));

  app.post("/api/v1/inbox/:key/answer", async (c) => {
    const input = await body<{
      answer?: "approve" | "deny";
      digest?: string;
      reason?: string;
      message?: string;
      edited_args?: unknown;
      acknowledge_hidden?: boolean;
    }>(c);
    if (typeof input.digest !== "string") throw new ConsoleError("console.invalid_request", "digest is required.");
    const result = await s.inbox.answer(c.req.param("key"), who(c), {
      answer: input.answer as "approve" | "deny",
      digest: input.digest,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.edited_args !== undefined ? { edited_args: input.edited_args } : {}),
      ...(input.acknowledge_hidden === true ? { acknowledge_hidden: true } : {}),
    });
    return c.json(result);
  });

  // ---- sources (DESIGN 7, 8) ----------------------------------------------------------------------------
  app.get("/api/v1/sources", (c) => {
    const kind = c.req.query("kind") as SourceKind | undefined;
    const list = s.sources.list(kind);
    const p = who(c);
    // Paths and DSNs are operator details: only unscoped admins see a source's config.
    const operator = p.scopes.has("admin") && p.tenants === null;
    const view = list.map((src) => (operator ? src : { ...src, config: {} }));
    return c.json({
      sources:
        kind === undefined || kind === "receipts"
          ? [{ id: CONSOLE_CHAIN, kind: "receipts", name: "Console", config: {}, created_at: null }, ...view]
          : view,
    });
  });

  app.post("/api/v1/sources", async (c) => {
    const p = admin(c);
    const input = await body<SourceInput>(c);
    const result = await s.sources.add(input);
    if (result.created) await audit(s.ids.next("op"), p, { action: "source_add", source: result.source.id });
    return c.json(
      {
        source: result.source,
        ...(result.credentials ? result.credentials : {}),
      },
      result.created ? 201 : 200,
    );
  });

  app.delete("/api/v1/sources/:source_id", async (c) => {
    const p = admin(c);
    const id = c.req.param("source_id");
    if (!s.sources.remove(id)) throw new ConsoleError("console.not_found", "No such source.");
    await audit(s.ids.next("op"), p, { action: "source_remove", source: id });
    return c.json({});
  });

  app.post("/api/v1/sources/:source_id/rotate-secret", async (c) => {
    const p = admin(c);
    const id = c.req.param("source_id");
    const credentials = await s.sources.rotateSecret(id);
    await audit(s.ids.next("op"), p, { action: "source_rotate_secret", source: id });
    return c.json(credentials);
  });

  app.get("/api/v1/sources/:source_id/files/*", (c) => {
    const source = s.sources.require(c.req.param("source_id"), "evals");
    // Eval runs carry a tenant only through run.json (E1); scoped principals see no unscoped eval sources.
    if (who(c).tenants !== null) throw new ConsoleError("console.not_found", "No such source.");
    const prefix = `/api/v1/sources/${source.id}/files/`;
    const rel = c.req.path.slice(prefix.length);
    return serveResultsFile(s.sources.root(source), rel, c.req.header("range") ?? null);
  });

  app.get("/api/v1/sources/:source_id/receipts", async (c) => {
    const q = c.req.query();
    const page = await s.receipts.list(c.req.param("source_id"), who(c), {
      ...(q.after ? { after: q.after } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.approval_id ? { approval_id: q.approval_id } : {}),
      ...(q.by ? { by: q.by } : {}),
      ...(q.tenant ? { tenant: q.tenant } : {}),
      after_seq: int(q.after_seq, 0),
      limit: int(q.limit, 100, 1, 1000),
    });
    return c.json(page);
  });

  app.get("/api/v1/sources/:source_id/verify", async (c) =>
    c.json(await s.receipts.verify(c.req.param("source_id"), who(c), c.req.query("tenant") || undefined)),
  );

  app.post("/api/v1/receipts/anchor", async (c) => {
    admin(c);
    const head = s.config.anchor_to ? await s.chain.anchorTo(s.config.anchor_to) : await s.chain.anchor();
    return c.json({ anchor: head });
  });

  app.get("/api/v1/sources/:source_id/approvals", async (c) => {
    const source = s.sources.require(c.req.param("source_id"), "hitl_store");
    const q = c.req.query();
    const page = await s.stores.approvals(source, {
      scope: tenantScope(who(c), q.tenant),
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.before ? { cursor: q.before } : {}),
      limit: int(q.limit, 50, 1, 500),
    });
    return c.json({ approvals: page.items, next: page.next });
  });

  // ---- runs from trajectory stores (DESIGN 5.5) ---------------------------------------------------------
  const runSource = (sourceId: string) =>
    new RunSource(jsonl(s.sources.root(s.sources.require(sourceId, "trajectories"))));

  app.get("/api/v1/runs", async (c) => {
    const p = who(c);
    const q = c.req.query();
    const ids = q.source_id ? [q.source_id] : s.sources.list("trajectories").map((x) => x.id);
    const runs = [];
    for (const id of ids) {
      for (const run of await runSource(id).list({
        scope: tenantScope(p, q.tenant),
        ...(q.status ? { status: q.status as never } : {}),
        ...(q.before ? { before: q.before } : {}),
        limit: int(q.limit, 50, 1, 500),
      }))
        runs.push({ ...run, source_id: id });
    }
    return c.json({ runs });
  });

  app.get("/api/v1/runs/:source_id/:trajectory_id", async (c) => {
    const q = c.req.query();
    const run = await runSource(c.req.param("source_id")).get(
      c.req.param("trajectory_id"),
      tenantScope(who(c), q.tenant),
      q.tenant || undefined,
    );
    if (!run) throw new ConsoleError("console.not_found", "No such run.");
    return c.json({ run });
  });

  // ---- tokens and users (DESIGN 3.5) --------------------------------------------------------------------
  app.get("/api/v1/tokens", (c) => {
    admin(c);
    return c.json({ tokens: s.auth.tokens() });
  });

  app.post("/api/v1/tokens", async (c) => {
    const p = admin(c);
    const input = await body<{ name?: string; scopes?: Scope[]; tenants?: string[] | null }>(c);
    if (typeof input.name !== "string" || !Array.isArray(input.scopes))
      throw new ConsoleError("console.invalid_request", "name and scopes are required.");
    // A principal grants only scopes it holds.
    const beyond = input.scopes.filter((scope) => SCOPES.includes(scope) && !p.scopes.has(scope));
    if (beyond.length > 0)
      throw new ConsoleError("console.forbidden", `You cannot grant scopes you do not hold: ${beyond.join(", ")}.`, {
        details: { scopes: beyond },
      });
    const { token, record } = await s.auth.createToken(input.name, input.scopes, {
      tenants: input.tenants ?? null,
      createdBy: p.by,
    });
    await audit(s.ids.next("op"), p, { action: "token_create", target: record.name, scopes: record.scopes });
    return c.json({ token, record }, 201);
  });

  app.delete("/api/v1/tokens/:name", async (c) => {
    const p = admin(c);
    if (!s.auth.revokeToken(c.req.param("name"))) throw new ConsoleError("console.not_found", "No such token.");
    await audit(s.ids.next("op"), p, { action: "token_revoke", target: c.req.param("name") });
    return c.json({});
  });

  app.get("/api/v1/users", (c) => {
    admin(c);
    return c.json({ users: s.auth.users() });
  });

  app.put("/api/v1/users/:id", async (c) => {
    const p = admin(c);
    const input = await body<{ role?: ConsoleRole; tenants?: string[] | null }>(c);
    if (!input.role || !ROLES.includes(input.role))
      throw new ConsoleError("console.invalid_request", `role is one of ${ROLES.join(", ")}.`);
    const id = c.req.param("id");
    if (id === LOCAL_USER) throw new ConsoleError("console.forbidden", "The local user is always admin.");
    // A role is a bundle of scopes: nobody grants one they do not hold, as with tokens.
    const beyond = roleScopes(input.role).filter((scope) => !p.scopes.has(scope));
    if (beyond.length > 0)
      throw new ConsoleError("console.forbidden", `You cannot grant scopes you do not hold: ${beyond.join(", ")}.`, {
        details: { scopes: beyond },
      });
    const user = s.auth.upsertUser(id, input.role, input.tenants ?? null, "api");
    await audit(s.ids.next("op"), p, { action: "user_role", target: id, role: input.role });
    return c.json({ user });
  });

  app.delete("/api/v1/users/:id", async (c) => {
    const p = admin(c);
    const id = c.req.param("id");
    if (id === LOCAL_USER) throw new ConsoleError("console.forbidden", "The local user cannot be removed.");
    // Removing a proxy user hands them `default_role`: that is a grant too.
    const fallback = s.auth.fallbackRole;
    const beyond = fallback ? roleScopes(fallback).filter((scope) => !p.scopes.has(scope)) : [];
    if (beyond.length > 0)
      throw new ConsoleError(
        "console.forbidden",
        `Removing this user leaves them on default_role (${fallback}), which grants scopes you do not hold: ${beyond.join(", ")}.`,
        { details: { scopes: beyond } },
      );
    if (!s.auth.removeUser(id)) throw new ConsoleError("console.not_found", "No such user.");
    await audit(s.ids.next("op"), p, { action: "user_remove", target: id });
    return c.json({});
  });

  /** End every session, or one user's. Live sockets of those sessions close within seconds. */
  app.post("/api/v1/auth/revoke-sessions", async (c) => {
    const p = admin(c);
    const input = await body<{ user_id?: string }>(c);
    const revoked = s.auth.revokeSessions(typeof input.user_id === "string" ? input.user_id : undefined);
    await audit(s.ids.next("op"), p, { action: "sessions_revoke", target: input.user_id ?? "*" });
    return c.json({ revoked });
  });

  // ---- identity and doctor ------------------------------------------------------------------------------
  app.get(
    "/api/v1/identity",
    (c) =>
      unscoped(c) &&
      c.json({
        peer_id: s.identity.peerId,
        fingerprint: formatFingerprint(s.identity.peerId),
        storage: s.identityVault.kind,
      }),
  );

  app.get("/api/v1/doctor", (c) => {
    // A capped CLI token may still diagnose: everything doctor reports is in the home it can already read.
    if (who(c).cliCapped) unscoped(c);
    else admin(c);
    const daemons = s.registry.list();
    const plaintext = plaintextSecrets(s.db, s.home, s.identityVault);
    const install = installRoot();
    const roots = s.protectedRoots();
    return c.json({
      home: s.home,
      auth_mode: s.auth.mode,
      identity_storage: s.identityVault.kind,
      secrets_encrypted: s.box.encrypted && plaintext.length === 0,
      plaintext_secrets: plaintext,
      daemons_without_isolation: daemons.filter((d) => d.child_isolation === "none").map((d) => d.daemon_id),
      home_coverage: s.homeGuard.coverage(),
      install_root: install ?? null,
      protected_roots: roots,
      install_protected: false,
      warnings: [
        ...(plaintext.length > 0
          ? [
              `Secrets stored in plaintext: ${plaintext.join(", ")}. Set VIEWPORT_CONSOLE_ENCRYPTION_KEY and restart to seal them.`,
            ]
          : []),
        ...(s.identityVault.kind === "file" && !s.box.encrypted
          ? [
              "The identity key is in identity.json without VIEWPORT_CONSOLE_ENCRYPTION_KEY: anything running as this OS user can read it.",
            ]
          : []),
        ...daemons
          .filter((d) => d.child_isolation === "none")
          .map(
            (d) =>
              `${d.label ?? d.name ?? d.daemon_id} reports no child isolation: agents on that machine running as the same OS user can read the daemon's home and Console's key. Run agents as a separate OS user or in a container.`,
          ),
        ...(s.homeGuard.warning() ? [s.homeGuard.warning()!] : []),
        ...(roots.length > 0 ? [installWarning(roots)] : []),
        ...roots.flatMap((root) => {
          const temp = installTempRoot(root);
          return temp
            ? [
                `${root} holds code Console runs and is inside ${temp}, a temp folder every sandboxed agent may write, whatever its working directory. Install or clone Console and its sibling packages somewhere else (a folder in your home that no session uses).`,
              ]
            : [];
        }),
        ...(s.auth.mode === "tailscale" && s.config.auth.tailscale?.trust_serve_headers === true
          ? [
              "auth.tailscale.trust_serve_headers is on: any process on this machine that connects to Console over loopback can send Tailscale-User-Login and sign in as any user in console.yaml. Use it only on a host where no agents or other untrusted processes run; otherwise bind Console to the tailnet address and leave it off.",
            ]
          : []),
      ],
      home_coverage_verified: s.homeGuard.verified(),
      cli_token: s.homeGuard.hiddenFromEveryDaemon() ? "full" : "read",
      checked_at: isoNow(s.clock),
    });
  });

  return app;
}

/**
 * No daemon protects Console's code from agent writes yet (only its home from reads), so `doctor` always says where
 * the install is and what follows.
 */
export const installWarning = (roots: readonly string[]): string =>
  `Console's code is not protected from agent writes: no daemon denies them yet. It runs code from ${roots.join(", ")}. An agent whose session working directory is, contains or sits inside one of these, or that can otherwise write them, can change what Console runs on its next start. Keep them outside every session's working directory, including agents you run yourself (Console refuses such a session only when it starts it).`;

const WEB_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

/** Files at the root of the built web UI (`packages/web/public` plus index.html), served or 404, never the SPA. */
const WEB_ROOT_FILES = new Set(["index.html", "favicon.svg", "theme-boot.js", "robots.txt", "manifest.webmanifest"]);

/**
 * The built web UI (`dist/web`). Client routes fall back to `index.html`. A request for build output, anything
 * under `/assets/` or one of the root files, that matches no file is a plain 404: after a rebuild the old chunk names are gone, and answering them with HTML would break the page
 * with a module error instead of letting a reload fetch the new ones. Hashed assets are immutable; `index.html` is
 * `no-cache`, so a reload always learns the current chunk names.
 */
function serveWeb(s: ConsoleServices, urlPath: string): Response {
  const web = s.web;
  if (!web)
    return new Response("Viewport Console API. The web UI is not built.", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  } catch {
    return notFound();
  }
  const segments = rel.split("/");
  // Dot segments (`.env`, `..`) are never routes and never served.
  if (segments.some((seg) => seg.startsWith("."))) return notFound();
  // Only build output can be a missing file: hashed chunks under /assets/ and the few files at the root. Every other
  // path is a client route, dots and all (inbox keys look like `d.dmn_abc.apr_123`).
  const wantsFile = segments[0] === "assets" || (segments.length === 1 && WEB_ROOT_FILES.has(rel));
  const file = rel === "" ? undefined : web.get(rel);
  if (file) return webFile(rel, file, segments[0] === "assets" ? "public, max-age=31536000, immutable" : "no-cache");
  if (wantsFile) return notFound();
  const index = web.get("index.html");
  return index ? webFile("index.html", index, "no-cache") : notFound();
}

/** A file from the in-memory web UI, with its sha256 as a strong ETag. */
function webFile(rel: string, file: WebFile, cacheControl: string): Response {
  return new Response(file.body, {
    headers: {
      "content-type": WEB_TYPES[path.extname(rel)] ?? "application/octet-stream",
      "cache-control": cacheControl,
      etag: `"${file.sha256}"`,
      "x-content-type-options": "nosniff",
    },
  });
}

function notFound(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
