import type { Clock } from "../clock.js";
import { ConsoleError } from "../errors.js";
import { type Database, json, parseJsonOr } from "../store/db.js";
import { Emitter } from "../util/emitter.js";
import { randomSecret, sha256Hex } from "../util/encoding.js";
import {
  type ConsoleRole,
  type Principal,
  ROLES,
  SCOPES,
  type Scope,
  tokenPrincipal,
  userPrincipal,
} from "./principal.js";
import type { IdentityProof, ProxyRequest } from "./proxy.js";

export const SIGN_IN_TTL_MS = 10 * 60_000;
export const SESSION_IDLE_MS = 7 * 24 * 3_600_000;
/** A session ends 30 days after sign-in however active it is. */
export const SESSION_MAX_MS = 30 * 24 * 3_600_000;
export const TICKET_TTL_MS = 30_000;
/** `created_by` of the CLI's own token: written on the machine only, never reachable through the API. */
export const LOCAL_CLI_CREATOR = "local:cli";
/** What a capped sign-in link (the CLI token's, in a home local agents can read) signs in with. */
/**
 * What the CLI's token may do in a home not every daemon hides (DESIGN 11 row 1): read only. An agent of some daemon
 * may read the token there, and `control` would let it start sessions and type into terminals on every paired
 * daemon, including remote ones whose sandbox is not its own.
 */
export const CLI_CAPPED_SCOPES: readonly Scope[] = ["read"];
/** The user local mode signs in as. */
export const LOCAL_USER = "local";

const TOKEN_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TENANT = /^[A-Za-z0-9._:-]{1,128}$/;

export interface UserRecord {
  id: string;
  role: ConsoleRole;
  tenants: string[] | null;
  origin: "config" | "api" | "local";
  created_at: string;
}

export interface TokenRecord {
  name: string;
  scopes: Scope[];
  tenants: string[] | null;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
}

export type AuthMode = "local" | "tailscale" | "cloudflare-access" | "header";

export interface AuthOptions {
  mode: AuthMode;
  /** Proxy modes: the proof that turns a request into an identity. */
  proof?: IdentityProof;
  /** Proxy modes: the role of an identity with no user record. Default: none (403). */
  defaultRole?: ConsoleRole;
  /**
   * Whether the CLI's token is capped to `CLI_CAPPED_SCOPES` right now (the home is not one every daemon hides).
   * Asked on every request and every live re-check, so a change in coverage applies at once. Default: never.
   */
  cliCapped?: () => boolean;
}

const validateTenants = (tenants: readonly string[] | null | undefined): string[] | null => {
  if (tenants == null) return null;
  for (const t of tenants)
    if (!TENANT.test(t)) throw new ConsoleError("console.invalid_request", `Invalid tenant ${JSON.stringify(t)}.`);
  return [...tenants];
};

/** Users, named tokens, local sign-in, bearer sessions, live tickets and proxy identities (DESIGN 3.5). */
export class Auth {
  readonly #tickets = new Map<string, { principal: Principal; expires: number }>();
  /** Fires when credentials change (a token revoked, a user removed or re-roled, sessions revoked): live sockets re-check. */
  readonly changes = new Emitter<{ changed: undefined }>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    readonly options: AuthOptions,
  ) {}

  get mode(): AuthMode {
    return this.options.mode;
  }

  #now(): string {
    return new Date(this.clock.now()).toISOString();
  }

  // ---- users ---------------------------------------------------------------------------------------------

  upsertUser(
    id: string,
    role: ConsoleRole,
    tenants: readonly string[] | null,
    origin: UserRecord["origin"],
  ): UserRecord {
    if (!ROLES.includes(role)) throw new ConsoleError("console.invalid_request", `Unknown role ${role}.`);
    if (id.length === 0 || id.length > 256) throw new ConsoleError("console.invalid_request", "Invalid user id.");
    const before = this.user(id);
    this.db.run(
      `INSERT INTO users (id, role, tenants, origin, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET role = excluded.role, tenants = excluded.tenants, origin = excluded.origin`,
      id,
      role,
      tenants === null ? null : json(validateTenants(tenants)),
      origin,
      this.#now(),
    );
    const after = this.user(id)!;
    if (before && (before.role !== after.role || JSON.stringify(before.tenants) !== JSON.stringify(after.tenants)))
      this.changes.emit("changed", undefined);
    return after;
  }

  user(id: string): UserRecord | undefined {
    const row = this.db.get<{ id: string; role: string; tenants: string | null; origin: string; created_at: string }>(
      "SELECT * FROM users WHERE id = ?",
      id,
    );
    return row
      ? {
          id: row.id,
          role: row.role as ConsoleRole,
          tenants: parseJsonOr<string[] | null>(row.tenants, null),
          origin: row.origin as UserRecord["origin"],
          created_at: row.created_at,
        }
      : undefined;
  }

  users(): UserRecord[] {
    return this.db.all<{ id: string }>("SELECT id FROM users ORDER BY id").map((r) => this.user(r.id)!);
  }

  // ---- named tokens ----------------------------------------------------------------------------------------

  /** Create `vct_<name>_<secret>`, shown once; only its SHA-256 is stored. */
  async createToken(
    name: string,
    scopes: readonly Scope[],
    options: { tenants?: readonly string[] | null; createdBy: string },
  ): Promise<{ token: string; record: TokenRecord }> {
    if (!TOKEN_NAME.test(name))
      throw new ConsoleError(
        "console.invalid_request",
        "Token names are 1 to 32 of a-z, 0-9 and -, starting with a letter or digit.",
      );
    if (scopes.length === 0 || scopes.some((s) => !SCOPES.includes(s)))
      throw new ConsoleError("console.invalid_request", `Scopes are any of ${SCOPES.join(", ")}.`);
    if (this.db.get("SELECT name FROM tokens WHERE name = ?", name))
      throw new ConsoleError("console.conflict", `A token named ${name} exists; remove it first.`);
    const token = `vct_${name}_${randomSecret()}`;
    this.db.run(
      "INSERT INTO tokens (name, hash, scopes, tenants, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      name,
      await sha256Hex(token),
      json([...new Set(scopes)]),
      options.tenants == null ? null : json(validateTenants(options.tenants)),
      options.createdBy,
      this.#now(),
    );
    return { token, record: this.tokens().find((t) => t.name === name)! };
  }

  tokens(): TokenRecord[] {
    return this.db
      .all<{
        name: string;
        scopes: string;
        tenants: string | null;
        created_by: string;
        created_at: string;
        last_used_at: string | null;
      }>("SELECT name, scopes, tenants, created_by, created_at, last_used_at FROM tokens ORDER BY name")
      .map((r) => ({
        name: r.name,
        scopes: parseJsonOr<Scope[]>(r.scopes, []),
        tenants: parseJsonOr<string[] | null>(r.tenants, null),
        created_by: r.created_by,
        created_at: r.created_at,
        last_used_at: r.last_used_at,
      }));
  }

  revokeToken(name: string): boolean {
    const removed = this.db.run("DELETE FROM tokens WHERE name = ?", name).changes > 0;
    if (removed) this.changes.emit("changed", undefined);
    return removed;
  }

  /** The role a proven identity with no user entry gets (proxy modes with `default_role`), if any. */
  get fallbackRole(): ConsoleRole | undefined {
    return this.options.mode !== "local" ? this.options.defaultRole : undefined;
  }

  /** Remove a user and end their sessions. */
  removeUser(id: string): boolean {
    this.db.run("DELETE FROM auth_sessions WHERE user_id = ?", id);
    const removed = this.db.run("DELETE FROM users WHERE id = ?", id).changes > 0;
    this.changes.emit("changed", undefined);
    return removed;
  }

  /** End every session (of one user, or of everyone). Returns how many ended. */
  revokeSessions(userId?: string): number {
    const n =
      userId === undefined
        ? this.db.run("DELETE FROM auth_sessions").changes
        : this.db.run("DELETE FROM auth_sessions WHERE user_id = ?", userId).changes;
    this.changes.emit("changed", undefined);
    return n;
  }

  /** Users provisioned by `console.yaml` that the file no longer lists (removed from the file, removed here). */
  pruneConfigUsers(keep: readonly string[]): string[] {
    const gone = this.db
      .all<{ id: string }>("SELECT id FROM users WHERE origin = 'config'")
      .map((r) => r.id)
      .filter((id) => !keep.includes(id));
    for (const id of gone) this.removeUser(id);
    return gone;
  }

  /**
   * The principal as it stands now: a live socket re-checks it periodically and on every credential change, so a
   * revoked token, a removed user or a narrowed role stops its stream. Undefined when it is gone.
   */
  async refresh(principal: Principal): Promise<Principal | undefined> {
    if (principal.session) return this.#bearer(principal.session);
    if (principal.kind === "token") {
      const row = this.db.get<{ name: string; scopes: string; tenants: string | null; created_by: string }>(
        "SELECT name, scopes, tenants, created_by FROM tokens WHERE name = ?",
        principal.id,
      );
      return row ? this.#token(row, false) : undefined;
    }
    const user = this.user(principal.id);
    if (user) return userPrincipal(user.id, user.role, user.tenants);
    // A proven identity with no user entry gets the configured default role now, never the one it signed in with
    // (a removed or re-roled user loses what it had).
    return this.options.defaultRole && this.options.mode !== "local"
      ? userPrincipal(principal.id, this.options.defaultRole, null)
      : undefined;
  }

  // ---- local sign-in (DESIGN 3.5, local mode) ----------------------------------------------------------------

  /** A 256-bit, single-use, 10 minute sign-in token. Only its hash is stored. */
  async mintSignIn(options: { scopes?: readonly Scope[] } = {}): Promise<string> {
    const token = randomSecret();
    this.db.run("DELETE FROM sign_in_tokens WHERE expires_at < ?", this.clock.now());
    this.db.run(
      "INSERT INTO sign_in_tokens (hash, expires_at, scopes) VALUES (?, ?, ?)",
      await sha256Hex(token),
      this.clock.now() + SIGN_IN_TTL_MS,
      options.scopes ? JSON.stringify(options.scopes) : null,
    );
    return token;
  }

  /** Exchange a sign-in token for a bearer session (`vcs_...`), once. */
  async exchange(signIn: string): Promise<{ session: string; user: UserRecord }> {
    const hash = await sha256Hex(signIn);
    const row = this.db.get<{ expires_at: number; scopes: string | null }>(
      "SELECT expires_at, scopes FROM sign_in_tokens WHERE hash = ?",
      hash,
    );
    this.db.run("DELETE FROM sign_in_tokens WHERE hash = ?", hash);
    if (!row || row.expires_at < this.clock.now())
      throw new ConsoleError(
        "console.unauthorized",
        "This sign-in link is used or expired. Run `viewport-console open`.",
      );
    const user = this.user(LOCAL_USER) ?? this.upsertUser(LOCAL_USER, "admin", null, "local");
    const scopes = row.scopes === null ? undefined : parseJsonOr<Scope[]>(row.scopes, []);
    return { session: await this.createSession(user.id, scopes ? { scopes } : {}), user };
  }

  /** A bearer session for an existing user (local sign-in, and `createTestConsole().as()`). */
  async createSession(userId: string, options: { scopes?: readonly Scope[] } = {}): Promise<string> {
    if (!this.user(userId)) throw new ConsoleError("console.not_found", `No user ${userId}.`);
    const session = `vcs_${randomSecret()}`;
    const now = this.#now();
    this.db.run(
      "INSERT INTO auth_sessions (hash, user_id, created_at, last_used_at, scopes) VALUES (?, ?, ?, ?, ?)",
      await sha256Hex(session),
      userId,
      now,
      now,
      options.scopes ? JSON.stringify(options.scopes) : null,
    );
    return session;
  }

  async signOut(session: string): Promise<void> {
    this.db.run("DELETE FROM auth_sessions WHERE hash = ?", await sha256Hex(session));
  }

  // ---- live tickets ------------------------------------------------------------------------------------

  /** A single-use, 30 second ticket for the live WebSocket (browsers cannot set headers on upgrades). */
  issueTicket(principal: Principal): string {
    const ticket = `vlt_${randomSecret()}`;
    const now = this.clock.now();
    for (const [t, v] of this.#tickets) if (v.expires < now) this.#tickets.delete(t);
    this.#tickets.set(ticket, { principal, expires: now + TICKET_TTL_MS });
    return ticket;
  }

  redeemTicket(ticket: string): Principal | undefined {
    const entry = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    if (!entry || entry.expires < this.clock.now() || !entry.principal.scopes.has("read")) return undefined;
    return entry.principal;
  }

  // ---- authentication ------------------------------------------------------------------------------------

  /**
   * The principal behind a request: a bearer token (`vct_` named token or `vcs_` session) in every mode, else in a
   * proxy mode the proxy's proof. Returns undefined when there is no valid credential (401).
   */
  async authenticate(request: ProxyRequest & { trustedLocal?: boolean }): Promise<Principal | undefined> {
    const header = request.headers.get("authorization");
    if (header !== null) {
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      return match ? this.#bearer(match[1]!, request.trustedLocal === true) : undefined;
    }
    if (this.options.mode === "local" || !this.options.proof) return undefined;
    const identity = await this.options.proof(request);
    if (!identity) return undefined;
    const user = this.user(identity);
    if (user) return userPrincipal(user.id, user.role, user.tenants);
    if (this.options.defaultRole) return userPrincipal(identity, this.options.defaultRole, null);
    throw new ConsoleError("console.forbidden", `${identity} is not a Console user. Ask an admin to add you.`);
  }

  /**
   * A named token's principal. The CLI's own token (only the CLI creates its marker; API-created tokens always record
   * a `console:` creator) is capped to read in a home not every daemon hides, unless the request comes from code in
   * this process (`trusted`: the CLI opened the home itself, which takes write access no sandboxed agent has).
   */
  #token(
    row: { name: string; scopes: string; tenants: string | null; created_by: string },
    trusted: boolean,
  ): Principal {
    const principal = tokenPrincipal(row.name, parseJsonOr<Scope[]>(row.scopes, []), parseJsonOr(row.tenants, null));
    if (row.created_by !== LOCAL_CLI_CREATOR) return principal;
    if (!trusted && this.options.cliCapped?.())
      return {
        ...principal,
        scopes: new Set(CLI_CAPPED_SCOPES.filter((s) => principal.scopes.has(s))),
        localCli: true,
        cliCapped: true,
      };
    return { ...principal, localCli: true };
  }

  async #bearer(secret: string, trusted = false): Promise<Principal | undefined> {
    const hash = await sha256Hex(secret);
    if (secret.startsWith("vct_")) {
      const row = this.db.get<{ name: string; scopes: string; tenants: string | null; created_by: string }>(
        "SELECT name, scopes, tenants, created_by FROM tokens WHERE hash = ?",
        hash,
      );
      if (!row) return undefined;
      this.db.run("UPDATE tokens SET last_used_at = ? WHERE name = ?", this.#now(), row.name);
      return this.#token(row, trusted);
    }
    if (secret.startsWith("vcs_")) {
      const row = this.db.get<{ user_id: string; last_used_at: string; created_at: string; scopes: string | null }>(
        "SELECT user_id, last_used_at, created_at, scopes FROM auth_sessions WHERE hash = ?",
        hash,
      );
      if (!row) return undefined;
      const now = this.clock.now();
      if (Date.parse(row.last_used_at) + SESSION_IDLE_MS < now || Date.parse(row.created_at) + SESSION_MAX_MS < now) {
        this.db.run("DELETE FROM auth_sessions WHERE hash = ?", hash);
        return undefined;
      }
      const user = this.user(row.user_id);
      if (!user) return undefined;
      this.db.run("UPDATE auth_sessions SET last_used_at = ? WHERE hash = ?", this.#now(), hash);
      const principal = userPrincipal(user.id, user.role, user.tenants);
      // A capped session never holds more than its cap, nor more than the user's role.
      const cap = row.scopes === null ? undefined : new Set(parseJsonOr<Scope[]>(row.scopes, []));
      const scopes = cap ? new Set([...principal.scopes].filter((scope) => cap.has(scope))) : principal.scopes;
      return { ...principal, scopes, session: secret };
    }
    return undefined;
  }
}
