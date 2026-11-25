import { parsePairLink as decodePairLink } from "@viewportai/daemon/client";
import { toBase64Url } from "../util/encoding.js";
import { daemonIdOf, groupFingerprint } from "./keys.js";

/**
 * Pair links (wire 5.2), parsed and validated locally with no network by the daemon's `parsePairLink` (C2).
 * Console keeps the original text (the daemon client redeems it) and the key as base64url (its records use it).
 */
export interface PairLink {
  /** The link as given. Holds the offer secret: never logged, never stored. */
  text: string;
  /** Raw 32-byte X25519 public key of the daemon (`k`). */
  daemonPublicKey: Uint8Array;
  daemonPublicKeyB64: string;
  offerId: string;
  /** 32-byte offer secret (`s`). */
  secret: Uint8Array;
  relayUrl?: string;
  /** Viewer relay token (`t`): an operator credential, stored as a secret. */
  relayToken?: string;
  directUrl?: string;
  /** Untrusted label (`n`). */
  name?: string;
}

export class PairLinkError extends Error {
  override readonly name = "PairLinkError";
}

/** Accepts a full link (`https://.../pair#...` or `viewport://pair#...`) or just its fragment. */
export function parsePairLink(input: string): PairLink {
  let decoded: ReturnType<typeof decodePairLink>;
  try {
    decoded = decodePairLink(input);
  } catch (cause) {
    throw new PairLinkError(cause instanceof Error ? cause.message : "The link is not a valid pair link.");
  }
  return { ...decoded, text: input, daemonPublicKeyB64: toBase64Url(decoded.daemonPublicKey) };
}

/** Everything the confirmation screen shows (DESIGN 4.4), derived locally. Holds no secret. */
export interface PairingPreview {
  /** From the link, unverified. */
  name: string | null;
  daemon_id: string;
  daemon_fingerprint: string[];
  console_peer_id: string;
  console_fingerprint: string[];
  targets: { direct: string | null; relay: string | null };
  offer_id: string;
}

export async function previewPairing(link: PairLink, consolePeerId: string): Promise<PairingPreview> {
  const daemonId = await daemonIdOf(link.daemonPublicKey);
  return {
    name: link.name ?? null,
    daemon_id: daemonId,
    daemon_fingerprint: groupFingerprint(daemonId),
    console_peer_id: consolePeerId,
    console_fingerprint: groupFingerprint(consolePeerId),
    targets: { direct: link.directUrl ?? null, relay: link.relayUrl ?? null },
    offer_id: link.offerId,
  };
}

/** `<base>#v=1&k=..&o=..&s=..&r=..&t=..&d=..&n=..` (the daemon side of wire 5.2; used by `inProcessDaemon`). */
export function encodePairLink(
  link: Omit<PairLink, "daemonPublicKeyB64" | "text">,
  base = "http://127.0.0.1:7071/pair",
): string {
  const params: [string, string | undefined][] = [
    ["v", "1"],
    ["k", toBase64Url(link.daemonPublicKey)],
    ["o", link.offerId],
    ["s", toBase64Url(link.secret)],
    ["r", link.relayUrl],
    ["t", link.relayToken],
    ["d", link.directUrl],
    ["n", link.name],
  ];
  const fragment = params
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const text = `${base.split("#")[0]}#${fragment}`;
  parsePairLink(text);
  return text;
}
