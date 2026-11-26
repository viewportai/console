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
    // NAT64 (64:ff9b::a.b.c.d, RFC 6052) reaches the embedded IPv4 address: check it.
    const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    // IPv4-mapped (::ffff:a.b.c.d): check the embedded IPv4 address.
    if (nat64 || (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)) {
      return forbiddenAddress(`${groups[6]! >>> 8}.${groups[6]! & 0xff}.${groups[7]! >>> 8}.${groups[7]! & 0xff}`);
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
      throw new ConsoleError("console.pair_failed", "The daemon is unreachable.", {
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
