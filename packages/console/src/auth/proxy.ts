import http from "node:http";
import net from "node:net";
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
}

export type IdentityProof = (request: ProxyRequest) => Promise<string | undefined>;

/** The slice of tailscaled's LocalAPI Console uses: who owns this tailnet address. */
export interface TailscaleLocalApi {
  whois(address: string): Promise<{ login: string } | undefined>;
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
                const login = (JSON.parse(body) as { UserProfile?: { LoginName?: string } }).UserProfile?.LoginName;
                resolve(res.statusCode === 200 && login ? { login } : undefined);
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

/** `tailscale`: ask the local tailscaled who owns the connecting address. */
export function tailscaleProof(api: TailscaleLocalApi): IdentityProof {
  return async ({ remoteAddress }) => {
    if (!remoteAddress) return undefined;
    return (await api.whois(remoteAddress))?.login;
  };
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
