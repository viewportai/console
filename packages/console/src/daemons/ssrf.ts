import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { ConsoleError } from "../errors.js";

/**
 * SSRF guard for pairing targets (DESIGN 4.2): dial only `ws:`/`wss:` URLs, never link-local or cloud metadata
 * addresses or the unspecified address. Loopback and private ranges stay allowed, because direct LAN pairing is the
 * point. Hostnames are resolved and every address is checked, so a name that points at metadata is refused too.
 */
export type Lookup = (hostname: string) => Promise<string[]>;

const defaultLookup: Lookup = async (hostname) => (await dnsLookup(hostname, { all: true })).map((a) => a.address);

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function expandIpv6(ip: string): number[] {
  const [head, tail] = ip.split("::") as [string, string?];
  const parse = (s: string | undefined) =>
    s ? s.split(":").flatMap((g) => (g.includes(".") ? v4Groups(g) : [Number.parseInt(g, 16)])) : [];
  const h = parse(head);
  const t = parse(tail);
  const zeros = ip.includes("::") ? new Array(8 - h.length - t.length).fill(0) : [];
  return [...h, ...zeros, ...t];
}

const v4Groups = (v4: string): number[] => {
  const n = ipv4ToInt(v4);
  return [n >>> 16, n & 0xffff];
};

/** Why an address may not be dialed, or undefined when it may. */
export function forbiddenAddress(address: string): string | undefined {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = net.isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    if (n >>> 24 === 0) return "the unspecified network (0.0.0.0/8)";
    if (n >>> 16 === (169 << 8) + 254) return "a link-local or cloud metadata address";
    if (ip === "100.100.100.200") return "a cloud metadata address";
    return undefined;
  }
  if (family === 6) {
    const groups = expandIpv6(ip);
    if (groups.every((g) => g === 0)) return "the unspecified address";
    if ((groups[0]! & 0xffc0) === 0xfe80) return "a link-local address";
    if (groups.join(":") === [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254].join(":")) return "a cloud metadata address";
    const v4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
    // 6to4 (2002:AABB:CCDD::/16, RFC 3056) embeds an IPv4 address in groups 1 and 2.
    if (groups[0] === 0x2002) return forbiddenAddress(v4(groups[1]!, groups[2]!));
    // NAT64 local-use 64:ff9b:1::/48 (RFC 8215): where the IPv4 address sits depends on the operator's prefix
    // length, so none of it is dialable.
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0x1) return "a local-use NAT64 address";
    // NAT64 well-known 64:ff9b::/96 (RFC 6052): check the embedded IPv4 address.
    const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d, deprecated but still parsed).
    const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const compatible = groups.slice(0, 6).every((g) => g === 0) && (groups[6] !== 0 || groups[7]! > 1);
    if (nat64 || mapped || compatible) {
      return forbiddenAddress(v4(groups[6]!, groups[7]!));
    }
    return undefined;
  }
  return undefined;
}

/** Throws `console.pair_target_forbidden` unless `url` is a ws(s) URL whose host resolves only to dialable addresses. */
export async function assertDialable(url: string, lookup: Lookup = defaultLookup): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConsoleError("console.pair_target_forbidden", "The target is not a URL.");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:")
    throw new ConsoleError("console.pair_target_forbidden", "Console only dials ws:// and wss:// targets.");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (net.isIP(host)) addresses = [host];
  else {
    try {
      addresses = await lookup(host);
    } catch {
      throw new ConsoleError("console.pair_unreachable", "The daemon is unreachable (its name did not resolve).", {
        details: { reason: "unreachable" },
      });
    }
  }
  for (const address of addresses) {
    const why = forbiddenAddress(address);
    if (why)
      throw new ConsoleError("console.pair_target_forbidden", `Console never dials ${why}.`, { details: { url } });
  }
}

/**
 * Why an address is on a private network (RFC 1918, carrier-grade NAT 100.64.0.0/10 which Tailscale uses, IPv6
 * unique local fc00::/7, and IPv4 embedded in IPv6), or undefined. Loopback is not private here: it is this machine.
 */
export function privateAddress(address: string): string | undefined {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = net.isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    if (n >>> 24 === 10) return "a private address (10.0.0.0/8)";
    if (n >>> 20 === (172 << 4) + 1) return "a private address (172.16.0.0/12)";
    if (n >>> 16 === (192 << 8) + 168) return "a private address (192.168.0.0/16)";
    if (n >>> 22 === (100 << 2) + 1) return "a shared address (100.64.0.0/10)";
    return undefined;
  }
  if (family === 6) {
    const groups = expandIpv6(ip);
    if ((groups[0]! & 0xfe00) === 0xfc00) return "a unique local address (fc00::/7)";
    const v4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
    if (groups[0] === 0x2002) return privateAddress(v4(groups[1]!, groups[2]!));
    const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const compatible = groups.slice(0, 6).every((g) => g === 0) && (groups[6] !== 0 || groups[7]! > 1);
    if (nat64 || mapped || compatible) return privateAddress(v4(groups[6]!, groups[7]!));
  }
  return undefined;
}

export interface ReplyTargetOptions {
  /** Allow private and shared ranges (a gate on the LAN or the tailnet). Loopback is always allowed. */
  allowPrivate?: boolean;
  lookup?: Lookup;
}

/**
 * The SSRF guard for HITL reply URLs (DESIGN 6.1): never link-local, cloud metadata or unspecified addresses (as for
 * pairing targets), and private ranges only with `allowPrivate`. Every resolved address is checked (a name that
 * resolves to metadata is refused too; one that does not resolve passes, since nothing can be sent to it). Throws
 * `console.invalid_request` with `details.reason: "reply_url_forbidden"`.
 */
export async function assertReplyTarget(url: string, options: ReplyTargetOptions = {}): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return checkReplyAddresses([host], options);
  let addresses: string[];
  try {
    addresses = await (options.lookup ?? defaultLookup)(host);
  } catch {
    // Registration may come before the gate is up: a name that does not resolve is accepted here and fails at send
    // time, where the pinned send resolves it again.
    return;
  }
  checkReplyAddresses(addresses, options);
}

function checkReplyAddresses(addresses: readonly string[], options: ReplyTargetOptions): void {
  for (const address of addresses) {
    const why = forbiddenAddress(address);
    if (why)
      throw new ConsoleError("console.invalid_request", `reply_url points at ${why}; Console never sends there.`, {
        details: { reason: "reply_url_forbidden", address },
      });
    const priv = options.allowPrivate ? undefined : privateAddress(address);
    if (priv)
      throw new ConsoleError(
        "console.invalid_request",
        `reply_url points at ${priv}. To send reviews to a gate on your network, add the source with allow_private: true (CLI: --allow-private).`,
        { details: { reason: "reply_url_private", address } },
      );
  }
}

/**
 * A fetch for HITL reply URLs that connects only to an address it checked (no DNS rebinding between the check and
 * the connect). The socket's own `lookup` resolves the name once, checks every address with the reply-URL rules, and
 * hands back the first; Host and TLS SNI stay the URL's name. Redirects are refused, as with `redirect: "error"`. A
 * name that does not resolve fails the send with `console.source_unreachable`.
 */
export function pinnedReplyFetch(options: ReplyTargetOptions = {}): typeof fetch {
  const lookup = options.lookup ?? defaultLookup;
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new ConsoleError("console.invalid_request", "reply_url must be http or https.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const pinned = async (): Promise<string> => {
      let addresses: string[];
      if (net.isIP(host)) addresses = [host];
      else {
        try {
          addresses = await lookup(host);
        } catch {
          addresses = [];
        }
        if (addresses.length === 0)
          throw new ConsoleError("console.source_unreachable", `The reply URL's host ${host} did not resolve.`);
      }
      checkReplyAddresses(addresses, options);
      return addresses[0]!;
    };
    const address = await pinned();
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    const headers = new Headers(init.headers);
    if (body !== undefined && !headers.has("content-length"))
      headers.set("content-length", String(Buffer.byteLength(body)));
    const mod = url.protocol === "https:" ? await import("node:https") : await import("node:http");
    return await new Promise<Response>((resolve, reject) => {
      const request = mod.request(
        {
          protocol: url.protocol,
          hostname: host,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET",
          headers: { ...Object.fromEntries(headers), host: url.host },
          ...(url.protocol === "https:" && !net.isIP(host) ? { servername: host } : {}),
          // The connection goes to the address checked above, never to a second resolution.
          lookup: ((_name: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
            const family = net.isIP(address);
            if (opts?.all) cb(null, [{ address, family }]);
            else cb(null, address, family);
          }) as never,
          timeout: 30_000,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.resume();
            reject(new TypeError(`fetch failed: the reply URL redirected (${status}); redirects are refused`));
            return;
          }
          const chunks: Buffer[] = [];
          response.on("data", (c: Buffer) => chunks.push(c));
          response.on("error", reject);
          response.on("end", () => {
            const out = new Headers();
            for (const [k, v] of Object.entries(response.headers))
              if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : v);
            resolve(
              new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: out }),
            );
          });
        },
      );
      request.on("timeout", () => request.destroy(new TypeError("fetch failed: the reply URL timed out")));
      request.on("error", reject);
      init.signal?.addEventListener("abort", () => request.destroy(new TypeError("fetch aborted")));
      if (body !== undefined) request.write(body);
      request.end();
    });
  }) as typeof fetch;
}
