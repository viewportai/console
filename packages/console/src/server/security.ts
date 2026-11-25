import { ConsoleError } from "../errors.js";

/** DESIGN 11 row 2: the strict CSP every response carries. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
].join("; ");

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

/** Where Console is reachable: the hosts `Host` may name and the origins `Origin` may carry (DESIGN 11 rows 5, 6). */
export interface Origins {
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
}

/** `127.0.0.1:<port>`, `localhost:<port>`, and the public URL's host. */
export function originsFor(port: number, publicUrl?: string, extraHosts: readonly string[] = []): Origins {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...extraHosts]);
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  if (publicUrl) {
    const url = new URL(publicUrl);
    hosts.add(url.host);
    origins.add(url.origin);
  }
  return { hosts, origins };
}

/** DNS rebinding (row 6): `Host` must be one Console answers to. */
export function checkHost(host: string | null | undefined, origins: Origins): void {
  if (!host || !origins.hosts.has(host.toLowerCase()))
    throw new ConsoleError("console.host_mismatch", "This Host is not one Console answers to.", { details: { host } });
}

/**
 * CSRF (row 5): an `Origin`, when sent, must be Console's own; `Sec-Fetch-Site`, when sent, must be same-origin or
 * none. Cookies are never used, so a request without a bearer token carries no ambient authority anyway.
 */
export function checkOrigin(headers: Headers, origins: Origins, options: { requireOrigin?: boolean } = {}): void {
  const origin = headers.get("origin");
  if (origin !== null && !origins.origins.has(origin))
    throw new ConsoleError("console.origin_mismatch", "Requests must come from Console's own origin.", {
      details: { origin },
    });
  if (origin === null && options.requireOrigin)
    throw new ConsoleError("console.origin_mismatch", "This request must carry Console's Origin.");
  const site = headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none")
    throw new ConsoleError("console.origin_mismatch", "Cross-site requests are refused.", {
      details: { sec_fetch_site: site },
    });
}
