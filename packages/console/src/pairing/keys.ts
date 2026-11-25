import { fromBase64Url, sha256, toBase32, toBase64Url } from "../util/encoding.js";

/**
 * X25519 keys and fingerprints (wire 5.1), browser-safe (WebCrypto only).
 *
 * STAND-IN: `@viewportai/daemon` implements `fingerprint`, `createIdentity` and the canonical-key check in its
 * channel module but exports none of them from a public subpath yet (C2 shipped `decodePairLink` internally; only
 * `./testing` exports `createIdentity`). This file is a faithful copy of wire 5.1 behind the same names. Delete it and
 * import the daemon's when `@viewportai/daemon/client` exports them; `test/pairing.test.ts` pins both against the
 * daemon's fixed test identity.
 */

/** A static X25519 identity: the raw public key, a WebCrypto private key, and the public key as base64url. */
export interface KeyIdentity {
  readonly publicKey: Uint8Array;
  readonly privateKey: CryptoKey;
  readonly publicKeyB64: string;
}

/** `{ v: 1, public_key_b64, private_key_b64 }`, the daemon's `identity.json` shape. */
export interface IdentityRecord {
  v: 1;
  public_key_b64: string;
  private_key_b64: string;
}

const P = (1n << 255n) - 19n;

/** 32 bytes, little endian, u < 2^255 - 19: X25519 ignores bit 255, so a non-canonical key has two fingerprints. */
export function isCanonicalX25519(key: Uint8Array): boolean {
  if (key.byteLength !== 32) return false;
  let u = 0n;
  for (let i = 31; i >= 0; i--) u = (u << 8n) | BigInt(key[i]!);
  return u < P;
}

/** `<prefix>_` + the first 26 characters of lowercase base32(SHA-256(raw public key)): 130 bits. */
export async function fingerprint(prefix: "vpd" | "vpp", publicKey: Uint8Array): Promise<string> {
  if (!isCanonicalX25519(publicKey)) throw new TypeError("not a canonical 32-byte X25519 public key");
  return `${prefix}_${toBase32(await sha256(publicKey)).slice(0, 26)}`;
}

export const daemonIdOf = (publicKey: Uint8Array): Promise<string> => fingerprint("vpd", publicKey);
export const peerIdOf = (publicKey: Uint8Array): Promise<string> => fingerprint("vpp", publicKey);

/**
 * A fingerprint as both sides show it (wire 5.3): the prefix, then the 26 characters in groups of 4.
 * `vpd_k3x9qm2a...` reads `vpd_k3x9 qm2a 7fpd hw4c n8ee tb5r zq`.
 */
export function groupFingerprint(id: string): string[] {
  const [prefix, rest = ""] = id.split("_", 2) as [string, string?];
  const groups = rest.match(/.{1,4}/g) ?? [];
  return groups.length === 0 ? [id] : [`${prefix}_${groups[0]}`, ...groups.slice(1)];
}

export const formatFingerprint = (id: string): string => groupFingerprint(id).join(" ");

/** A fresh identity. Extractable so Console can keep it in the keychain or `identity.json`. */
export async function createKeyIdentity(): Promise<KeyIdentity> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { publicKey, privateKey: pair.privateKey, publicKeyB64: toBase64Url(publicKey) };
}

export async function serializeKeyIdentity(identity: KeyIdentity): Promise<IdentityRecord> {
  const jwk = await crypto.subtle.exportKey("jwk", identity.privateKey);
  if (typeof jwk.d !== "string") throw new TypeError("private key is not extractable");
  return { v: 1, public_key_b64: identity.publicKeyB64, private_key_b64: jwk.d };
}

/** Parse a record and check its public key matches its private key. */
export async function parseKeyIdentity(record: unknown): Promise<KeyIdentity> {
  const r = record as Partial<IdentityRecord> | null;
  if (r?.v !== 1 || typeof r.private_key_b64 !== "string" || typeof r.public_key_b64 !== "string") {
    throw new TypeError("identity record is not { v: 1, public_key_b64, private_key_b64 }");
  }
  const publicKey = fromBase64Url(r.public_key_b64);
  if (!isCanonicalX25519(publicKey)) throw new TypeError("identity public key is not canonical");
  let privateKey: CryptoKey;
  try {
    // WebCrypto checks that `x` is the public key of `d`: a record whose halves disagree is refused here.
    privateKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "X25519", d: r.private_key_b64, x: r.public_key_b64 },
      { name: "X25519" },
      true,
      ["deriveBits"],
    );
  } catch (cause) {
    throw new TypeError("identity public key does not match its private key", { cause });
  }
  return { publicKey, privateKey, publicKeyB64: r.public_key_b64 };
}
