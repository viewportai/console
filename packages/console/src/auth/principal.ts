import { ConsoleError } from "../errors.js";

/** Console roles reuse the daemon's words so "min(Console role, peer role)" compares like with like (DESIGN 3.5). */
export type ConsoleRole = "viewer" | "controller" | "admin";
/** Token scopes. `approve` is granted only explicitly, by an admin. */
export type Scope = "read" | "control" | "approve" | "admin";

export const ROLES: readonly ConsoleRole[] = ["viewer", "controller", "admin"];
export const SCOPES: readonly Scope[] = ["read", "control", "approve", "admin"];

const ROLE_SCOPES: Record<ConsoleRole, readonly Scope[]> = {
  viewer: ["read"],
  controller: ["read", "control", "approve"],
  admin: ["read", "control", "approve", "admin"],
};

/** Who is asking: a signed-in person or a named token. */
export interface Principal {
  kind: "user" | "token";
  /** User id (email, Tailscale login, `local`) or token name. */
  id: string;
  /** How answers and control actions are attributed: `console:<user>` or `console:token:<name>`. */
  by: string;
  scopes: ReadonlySet<Scope>;
  /** `null`: every tenant. A list: only these tenants' records; records with no tenant are hidden (3.6). */
  tenants: readonly string[] | null;
  /** The bearer session this principal came from, when it is a user session. */
  session?: string;
  /**
   * The local CLI's own token (`<home>/cli-token`), created on the machine, never through the API. It may mint
   * sign-in links, which makes it approve-equivalent: part of the same-OS-user boundary (DESIGN 11 row 1).
   */
  localCli?: true;
  /** The CLI's token, capped to read because the home is not one every daemon hides (DESIGN 11 row 1). */
  cliCapped?: true;
}

/** The scopes a role carries. */
export function roleScopes(role: ConsoleRole): readonly Scope[] {
  return ROLE_SCOPES[role];
}

export function userPrincipal(id: string, role: ConsoleRole, tenants: readonly string[] | null): Principal {
  return { kind: "user", id, by: `console:${id}`, scopes: new Set(ROLE_SCOPES[role]), tenants };
}

export function tokenPrincipal(name: string, scopes: readonly Scope[], tenants: readonly string[] | null): Principal {
  return { kind: "token", id: name, by: `console:token:${name}`, scopes: new Set(scopes), tenants };
}

/** The role a principal acts with: the highest whose scopes it holds. */
export function roleOf(principal: Principal): ConsoleRole {
  if (principal.scopes.has("admin")) return "admin";
  if (principal.scopes.has("control") || principal.scopes.has("approve")) return "controller";
  return "viewer";
}

/** Throws `console.forbidden` unless the principal holds `scope`. */
export function requireScope(principal: Principal, scope: Scope): void {
  if (!principal.scopes.has(scope))
    throw new ConsoleError("console.forbidden", `This needs the ${scope} permission.`, { details: { needs: scope } });
}

/**
 * The effective permission on a daemon's sessions (DESIGN 3.5): min(Console role, Console's peer role on that
 * daemon). A daemon that paired Console as a `viewer` cannot be controlled through Console by anyone.
 */
export function requireOnDaemon(principal: Principal, scope: "control" | "approve", peerRole: string): void {
  requireScope(principal, scope);
  if (peerRole !== "controller")
    throw new ConsoleError("console.forbidden", "This daemon paired Console as a viewer: it cannot be controlled.", {
      details: { peer_role: peerRole },
    });
}

/** Tenant scope (DESIGN 3.6), applied after roles. */
export function canSeeTenant(principal: Principal, tenant: string | null | undefined): boolean {
  if (principal.tenants === null) return true;
  return tenant != null && principal.tenants.includes(tenant);
}

/** Throws `console.not_found` (not forbidden: a scoped principal must not learn other tenants' ids exist). */
export function requireTenant(principal: Principal, tenant: string | null | undefined, what = "record"): void {
  if (!canSeeTenant(principal, tenant)) throw new ConsoleError("console.not_found", `No such ${what}.`);
}

/** The tenant filter a query runs with: the principal's scope, narrowed by a requested `?tenant=`. */
export function tenantScope(principal: Principal, requested?: string): readonly string[] | null {
  if (requested === undefined || requested === "") return principal.tenants;
  if (principal.tenants === null) return [requested];
  return principal.tenants.includes(requested) ? [requested] : [];
}
