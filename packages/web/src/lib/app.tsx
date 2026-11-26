import { ConsoleApiError, ConsoleClient, type Me } from "@viewportai/console/client";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { offsetFromDateHeader } from "./time";

/**
 * What every screen needs: the typed client, who is signed in, and what they may do. The server enforces roles,
 * tenant scope and peer roles on every request; the UI only hides what a user cannot do (DESIGN 3.5).
 */
export interface Permissions {
  /** Answer approvals: a controller or admin, or a token with the `approve` scope. */
  approve: boolean;
  /** Start, input, resize, interrupt, stop. */
  control: boolean;
  /** Pair, sources, users, tokens, doctor. */
  admin: boolean;
}

export function permissionsOf(me: Pick<Me, "scopes"> | undefined): Permissions {
  const scopes = new Set(me?.scopes ?? []);
  return { approve: scopes.has("approve"), control: scopes.has("control"), admin: scopes.has("admin") };
}

/** A daemon that paired Console as a viewer cannot be controlled through Console by anyone (DESIGN 3.5). */
export function canControlDaemon(perms: Permissions, daemonRole: "viewer" | "controller" | undefined): boolean {
  return perms.control && daemonRole === "controller";
}

export interface AppContextValue {
  client: ConsoleClient;
  me: Me;
  perms: Permissions;
  /** Console's clock minus this browser's (ms), measured at sign-in. */
  serverOffsetMs: number;
  signOut(): Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ value, children }: { value: AppContextValue; children: ReactNode }) {
  const memo = useMemo(() => value, [value]);
  return <AppContext.Provider value={memo}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp outside AppProvider");
  return value;
}

export function createClient(token: string | undefined, origin = window.location.origin): ConsoleClient {
  return new ConsoleClient({ url: origin, ...(token ? { token } : { token: "" }) });
}

/** Measure Console's clock against this browser's from the `Date` header of `/health`. */
export async function measureServerOffset(client: ConsoleClient): Promise<number> {
  try {
    const sent = Date.now();
    const response = await client.raw("GET", "/health");
    return offsetFromDateHeader(response.headers.get("date"), sent, Date.now());
  } catch {
    return 0;
  }
}

export const isUnauthorized = (error: unknown) => error instanceof ConsoleApiError && error.status === 401;

/** An error's code and message for display; network failures become plain words. */
export function describeError(error: unknown): { code: string; message: string; status?: number } {
  if (error instanceof ConsoleApiError) return { code: error.code, message: error.message, status: error.status };
  if (error instanceof TypeError) return { code: "network", message: "Console is unreachable. Is it running?" };
  if (error instanceof Error) return { code: "error", message: error.message };
  return { code: "error", message: String(error) };
}

/**
 * Query retries: a 429 (`console.rate_limited`, a per-principal read limit) is retried gently with backoff; other
 * 4xx answers are final; transport and 5xx errors retry a little.
 */
export function shouldRetry(count: number, error: unknown): boolean {
  const { code, status } = describeError(error);
  if (code === "console.rate_limited" || status === 429) return count < 5;
  return status !== undefined && status < 500 ? false : count < 2;
}

/** Backoff between retries: 1 s, 2 s, 4 s, up to 15 s. */
export const retryDelay = (count: number): number => Math.min(15_000, 1000 * 2 ** count);
