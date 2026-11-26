import { ed25519PublicKeyText } from "@viewportai/hitl/crypto";
import { ConsoleError } from "../errors.js";
import { fromBase64Url, toBase64Url } from "../util/encoding.js";
import type { Database } from "./db.js";
import type { SecretBox } from "./secrets.js";

/**
 * Console's Ed25519 review key (HITL H5): it signs every review Console sends a gate's `console` channel and every
 * status answer Console gives it. The private key never leaves Console; gates hold only the public key, from the
 * `?k=` of `VIEWPORT_HITL_CONSOLE_URL`. Kept like the other secrets at rest: sealed under
 * `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set (DESIGN 3.3).
 */
export interface ReviewKey {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  /** `whpk_<base64>`: what the console URL's `k` carries. */
  readonly publicKeyText: string;
}

const CONTEXT = "viewport.console/v1 review_key";

async function fromPkcs8(pkcs8: Uint8Array): Promise<ReviewKey> {
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as Uint8Array<ArrayBuffer>,
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x! },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  return { privateKey, publicKey, publicKeyText: await ed25519PublicKeyText(publicKey) };
}

/** Where the review key's private half lives: the OS keychain when available, else the database, sealed. */
export interface ReviewKeyKeychain {
  getPassword(): Promise<string | null | undefined>;
  setPassword(password: string): Promise<void>;
}

/**
 * Load the review key, creating it on first use (review M5: it signs approvals, so it is kept like the identity).
 * With a keychain it lives there (a key found sealed in the database is moved over); without one it is sealed in
 * the database under `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set.
 */
export async function loadOrCreateReviewKey(
  db: Database,
  box: SecretBox,
  keychain?: ReviewKeyKeychain,
): Promise<ReviewKey> {
  const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'review_key'");
  try {
    if (keychain) {
      const stored = await keychain.getPassword();
      if (stored) return await fromPkcs8(fromBase64Url(stored));
      if (row) {
        const pkcs8 = await box.open(row.value, CONTEXT);
        await keychain.setPassword(pkcs8);
        db.run("DELETE FROM meta WHERE key = 'review_key'");
        return await fromPkcs8(fromBase64Url(pkcs8));
      }
    } else if (row) return await fromPkcs8(fromBase64Url(await box.open(row.value, CONTEXT)));
  } catch (cause) {
    if (cause instanceof ConsoleError) throw cause;
    throw new ConsoleError("console.identity_invalid", "Console's review key is invalid.", { cause });
  }
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  if (keychain) {
    await keychain.setPassword(pkcs8);
    return fromPkcs8(fromBase64Url(pkcs8));
  }
  db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('review_key', ?)", await box.seal(pkcs8, CONTEXT));
  return loadOrCreateReviewKey(db, box, keychain);
}

/** Context strings of the review key, for re-sealing. */
export const REVIEW_KEY_CONTEXT = CONTEXT;
