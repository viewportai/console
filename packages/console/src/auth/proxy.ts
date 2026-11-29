import http from "node:http";
import net from "node:net";
import os from "node:os";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { timingSafeEqualText } from "../util/encoding.js";

/**
 * Proxy proofs (DESIGN 3.5): the proxy must prove who the user is, not just assert a header. Each returns the
 * identity, or `undefined` when there is no valid proof (the request is then 401).
 */
export interface ProxyRequest {
  headers: Headers;
  /** The TCP peer address of the connection (not a forwarded header). */
  remoteAddress: string | undefined;
  /** The TCP peer port, when the host knows it. Tailscale's whois needs it to map a proxied loopback connection. */
  remotePort?: number | undefined;
}

export type IdentityProof = (request: ProxyRequest) => Promise<string | undefined>;

/** What tailscaled's whois says about a connection: the user, and the addresses of the node it came from. */
export interface TailscaleWhois {
  login: string;
  /** The node's tailnet addresses (`Node.Addresses`, prefixes like `100.64.0.7/32`), when tailscaled lists them. */
  nodeAddresses?: readonly string[];
}

/** The slice of tailscaled's LocalAPI Console uses: who owns this tailnet `ip:port` (or bare address). */
export interface TailscaleLocalApi {
  whois(address: string): Promise<TailscaleWhois | undefined>;
}

/** LocalAPI over tailscaled's Unix socket (`/localapi/v0/whois?addr=`). */
export function tailscaleSocket(socketPath = "/var/run/tailscale/tailscaled.sock"): TailscaleLocalApi {
  return {
    whois: (address) =>
      new Promise((resolve) => {
        const req = http.request(
          {
            socketPath,
            path: `/localapi/v0/whois?addr=${encodeURIComponent(address)}`,
            headers: { host: "local-tailscaled.sock" },
            timeout: 2000,
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              body += chunk;
            });
            res.on("end", () => {
              try {
                const parsed = JSON.parse(body) as {
                  UserProfile?: { LoginName?: string };
                  Node?: { Addresses?: unknown };
                };
                const login = parsed.UserProfile?.LoginName;
                const addresses = parsed.Node?.Addresses;
                const nodeAddresses = Array.isArray(addresses)
                  ? addresses.filter((a): a is string => typeof a === "string")
                  : undefined;
                resolve(
                  res.statusCode === 200 && login ? { login, ...(nodeAddresses ? { nodeAddresses } : {}) } : undefined,
                );
              } catch {
                resolve(undefined);
              }
            });
          },
        );
        req.on("error", () => resolve(undefined));
        req.on("timeout", () => {
          req.destroy();
          resolve(undefined);
        });
        req.end();
      }),
  };
}

export interface TailscaleProofOptions {
  /**
   * Trust `Tailscale-User-Login` on a loopback connection that whois cannot map: what `tailscale serve` sets when it
   * proxies to Console on 127.0.0.1. Any process on this machine can connect to loopback and send that header, so
   * this is safe only on a host where nothing untrusted runs (no agents). Off by default.
   */
  trustServeHeaders?: boolean;
  /** This machine's own addresses (every interface, tailnet included). Injectable for tests. */
  localAddresses?: () => Iterable<string>;
}

/** Every address on this machine's interfaces, the tailnet address included. */
export function machineAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((i) => normalizeAddress(i.address)));
}

const isLoopback = (address: string): boolean =>
  address === "::1" || (net.isIPv4(address) && address.startsWith("127."));

/** `ip:port` as tailscaled's whois parses it (`[v6]:port`), or the bare address without a port. */
const addrPort = (address: string, port: number | undefined): string =>
  port === undefined ? address : net.isIPv6(address) ? `[${address}]:${port}` : `${address}:${port}`;

/**
 * `tailscale`: ask the local tailscaled who owns the connection (`whois` of its `ip:port`).
 *
 * - A connection from one of this machine's own addresses (its tailnet address included) is never given an identity:
 *   whois would name this node's owner, so any process on the host would sign in as them.
 * - A loopback connection gets an identity only when whois maps its `ip:port` to another node (tailscaled proxied
 *   it), or, with `trustServeHeaders`, from the `Tailscale-User-Login` header `tailscale serve` sets.
 * - Any other address: whois decides, and a node that is this machine is refused.
 */
export function tailscaleProof(api: TailscaleLocalApi, options: TailscaleProofOptions = {}): IdentityProof {
  const local = options.localAddresses ?? machineAddresses;
  return async ({ headers, remoteAddress, remotePort }) => {
    if (!remoteAddress) return undefined;
    const address = normalizeAddress(remoteAddress);
    if (net.isIP(address) === 0) return undefined;
    const own = new Set([...local()].map(normalizeAddress));
    const loopback = isLoopback(address);
    if (own.has(address) && !loopback) return undefined;
    // A bare loopback address names no one: only its port can map to a proxied connection.
    if (loopback && remotePort === undefined) return serveHeader(headers, options);
    const who = await api.whois(addrPort(address, remotePort));
    if (who) {
      // A node is this machine when one of its tailnet addresses is ours. Unknown addresses on loopback: refuse.
      const nodeAddresses = (who.nodeAddresses ?? []).map((a) => normalizeAddress(a.split("/")[0]!));
      const thisNode = nodeAddresses.some((a) => own.has(a));
      if (!thisNode && !(loopback && nodeAddresses.length === 0)) return who.login;
      if (!loopback) return undefined;
    }
    return loopback ? serveHeader(headers, options) : undefined;
  };
}

/** `Tailscale-User-Login` from `tailscale serve`, only when the deployment opted in (loopback callers only). */
function serveHeader(headers: Headers, options: TailscaleProofOptions): string | undefined {
  if (!options.trustServeHeaders) return undefined;
  const login = headers.get("tailscale-user-login")?.trim();
  return login ? login : undefined;
}

export interface CloudflareAccessOptions {
  /** `<team>` in `<team>.cloudflareaccess.com`. */
  team: string;
  /** The application's AUD tag. */
  audience: string;
  /** Key source; default the team's JWKS endpoint. Injectable for tests. */
  keys?: JWTVerifyGetKey;
}

/** `cloudflare-access`: verify `Cf-Access-Jwt-Assertion` (signature, issuer, audience, expiry) on every request. */
export function cloudflareAccessProof(options: CloudflareAccessOptions): IdentityProof {
  const issuer = `https://${options.team}.cloudflareaccess.com`;
  const keys = options.keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async ({ headers }) => {
    const token = headers.get("cf-access-jwt-assertion");
    if (!token) return undefined;
    try {
      // Pinned to RS256 (Cloudflare Access signs with it) and `exp` required: no algorithm confusion, no eternal token.
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: options.audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "email"],
      });
      return typeof payload.email === "string" && payload.email !== "" ? payload.email : undefined;
    } catch {
      return undefined;
    }
  };
}

export interface HeaderProofOptions {
  /** The shared secret the proxy sets in `X-Viewport-Proxy-Secret`. */
  secret: string;
  /** CIDRs the proxy connects from. A request from elsewhere has no proof, whatever its headers say. */
  trustedProxies: readonly string[];
  /** The header carrying the identity, e.g. `X-Forwarded-Email`. */
  identityHeader: string;
}

/** Parse CIDRs into a BlockList (exact addresses allowed). Throws on a malformed entry. */
export function cidrList(cidrs: readonly string[]): net.BlockList {
  const list = new net.BlockList();
  for (const cidr of cidrs) {
    const [address, bits] = cidr.split("/") as [string, string?];
    const family = net.isIP(address);
    if (family === 0) throw new TypeError(`not an address: ${cidr}`);
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(bits), type);
  }
  return list;
}

/** Strip an IPv4-mapped IPv6 prefix so `::ffff:10.0.0.1` matches `10.0.0.0/8`. */
const normalizeAddress = (address: string): string => address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");

export function isTrusted(list: net.BlockList, address: string | undefined): boolean {
  if (!address) return false;
  const a = normalizeAddress(address);
  const family = net.isIP(a);
  return family !== 0 && list.check(a, family === 6 ? "ipv6" : "ipv4");
}

/** `header`: a constant-time shared secret, from a trusted proxy address, plus the identity header. */
export function headerProof(options: HeaderProofOptions): IdentityProof {
  const trusted = cidrList(options.trustedProxies);
  return async ({ headers, remoteAddress }) => {
    const secret = headers.get("x-viewport-proxy-secret");
    if (secret === null || !timingSafeEqualText(secret, options.secret)) return undefined;
    if (!isTrusted(trusted, remoteAddress)) return undefined;
    const identity = headers.get(options.identityHeader)?.trim();
    return identity ? identity : undefined;
  };
}
