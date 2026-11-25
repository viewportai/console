import type { Clock } from "../clock.js";
import { ConsoleError } from "../errors.js";
import { type Database, json, parseJsonOr } from "../store/db.js";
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
export const TICKET_TTL_MS = 30_000;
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
    this.db.run(
      `INSERT INTO users (id, role, tenants, origin, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET role = excluded.role, tenants = excluded.tenants, origin = excluded.origin`,
      id,
      role,
      tenants === null ? null : json(validateTenants(tenants)),
      origin,
      this.#now(),
    );
    return this.user(id)!;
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
    return this.db.run("DELETE FROM tokens WHERE name = ?", name).changes > 0;
  }

  // ---- local sign-in (DESIGN 3.5, local mode) ----------------------------------------------------------------

  /** A 256-bit, single-use, 10 minute sign-in token. Only its hash is stored. */
  async mintSignIn(): Promise<string> {
    const token = randomSecret();
    this.db.run("DELETE FROM sign_in_tokens WHERE expires_at < ?", this.clock.now());
    this.db.run(
      "INSERT INTO sign_in_tokens (hash, expires_at) VALUES (?, ?)",
      await sha256Hex(token),
      this.clock.now() + SIGN_IN_TTL_MS,
    );
    return token;
  }

  /** Exchange a sign-in token for a bearer session (`vcs_...`), once. */
  async exchange(signIn: string): Promise<{ session: string; user: UserRecord }> {
    const hash = await sha256Hex(signIn);
    const row = this.db.get<{ expires_at: number }>("SELECT expires_at FROM sign_in_tokens WHERE hash = ?", hash);
    this.db.run("DELETE FROM sign_in_tokens WHERE hash = ?", hash);
    if (!row || row.expires_at < this.clock.now())
      throw new ConsoleError(
        "console.unauthorized",
        "This sign-in link is used or expired. Run `viewport-console open`.",
      );
    const user = this.user(LOCAL_USER) ?? this.upsertUser(LOCAL_USER, "admin", null, "local");
    return { session: await this.createSession(user.id), user };
  }

  /** A bearer session for an existing user (local sign-in, and `createTestConsole().as()`). */
  async createSession(userId: string): Promise<string> {
    if (!this.user(userId)) throw new ConsoleError("console.not_found", `No user ${userId}.`);
    const session = `vcs_${randomSecret()}`;
    const now = this.#now();
    this.db.run(
      "INSERT INTO auth_sessions (hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)",
      await sha256Hex(session),
      userId,
      now,
      now,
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
    return entry && entry.expires >= this.clock.now() ? entry.principal : undefined;
  }

  // ---- authentication ------------------------------------------------------------------------------------

  /**
   * The principal behind a request: a bearer token (`vct_` named token or `vcs_` session) in every mode, else in a
   * proxy mode the proxy's proof. Returns undefined when there is no valid credential (401).
   */
  async authenticate(request: ProxyRequest): Promise<Principal | undefined> {
    const header = request.headers.get("authorization");
    if (header !== null) {
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      return match ? this.#bearer(match[1]!) : undefined;
    }
    if (this.options.mode === "local" || !this.options.proof) return undefined;
    const identity = await this.options.proof(request);
    if (!identity) return undefined;
    const user = this.user(identity);
    if (user) return userPrincipal(user.id, user.role, user.tenants);
    if (this.options.defaultRole) return userPrincipal(identity, this.options.defaultRole, null);
    throw new ConsoleError("console.forbidden", `${identity} is not a Console user. Ask an admin to add you.`);
  }

  async #bearer(secret: string): Promise<Principal | undefined> {
    const hash = await sha256Hex(secret);
    if (secret.startsWith("vct_")) {
      const row = this.db.get<{ name: string; scopes: string; tenants: string | null }>(
        "SELECT name, scopes, tenants FROM tokens WHERE hash = ?",
        hash,
      );
      if (!row) return undefined;
      this.db.run("UPDATE tokens SET last_used_at = ? WHERE name = ?", this.#now(), row.name);
      return tokenPrincipal(row.name, parseJsonOr<Scope[]>(row.scopes, []), parseJsonOr(row.tenants, null));
    }
    if (secret.startsWith("vcs_")) {
      const row = this.db.get<{ user_id: string; last_used_at: string }>(
        "SELECT user_id, last_used_at FROM auth_sessions WHERE hash = ?",
        hash,
      );
      if (!row) return undefined;
      if (Date.parse(row.last_used_at) + SESSION_IDLE_MS < this.clock.now()) {
        this.db.run("DELETE FROM auth_sessions WHERE hash = ?", hash);
        return undefined;
      }
      const user = this.user(row.user_id);
      if (!user) return undefined;
      this.db.run("UPDATE auth_sessions SET last_used_at = ? WHERE hash = ?", this.#now(), hash);
      return { ...userPrincipal(user.id, user.role, user.tenants), session: secret };
    }
    return undefined;
  }
}
