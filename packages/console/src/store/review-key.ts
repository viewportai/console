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

/** Load the review key from the database, creating it on first use. */
export async function loadOrCreateReviewKey(db: Database, box: SecretBox): Promise<ReviewKey> {
  const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'review_key'");
  if (row) {
    try {
      return await fromPkcs8(fromBase64Url(await box.open(row.value, CONTEXT)));
    } catch (cause) {
      if (cause instanceof ConsoleError) throw cause;
      throw new ConsoleError("console.identity_invalid", "Console's review key is invalid.", { cause });
    }
  }
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  db.run(
    "INSERT OR IGNORE INTO meta (key, value) VALUES ('review_key', ?)",
    await box.seal(toBase64Url(pkcs8), CONTEXT),
  );
  return loadOrCreateReviewKey(db, box);
}
