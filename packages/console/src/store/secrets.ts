import { ConsoleError } from "../errors.js";
import { fromBase64Url, fromUtf8, randomBytes, toBase64Url, utf8 } from "../util/encoding.js";

/**
 * Secrets at rest (relay tokens, HITL source secrets, the identity file): AES-256-GCM under
 * `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set, else stored as `plain.` (DESIGN 3.3; `doctor` reports which).
 * The key is 32 random bytes as base64url (43 characters) or hex (64 characters).
 */
export interface SecretBox {
  readonly encrypted: boolean;
  seal(plaintext: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
}

function parseKey(text: string): Uint8Array {
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Uint8Array.from(trimmed.match(/../g)!, (h) => Number.parseInt(h, 16));
  try {
    const bytes = fromBase64Url(trimmed.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
    if (bytes.byteLength === 32) return bytes;
  } catch {
    // fall through
  }
  throw new ConsoleError(
    "console.encryption_key_invalid",
    "VIEWPORT_CONSOLE_ENCRYPTION_KEY must be 32 random bytes as base64url or hex (for example: openssl rand -hex 32).",
  );
}

/** A secret box keyed by `key` (base64url or hex), or a plaintext one when `key` is undefined. */
export async function secretBox(key: string | undefined): Promise<SecretBox> {
  if (key === undefined || key === "") return plainBox;
  const raw = parseKey(key);
  const cryptoKey = await crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return {
    encrypted: true,
    async seal(plaintext, context) {
      const iv = randomBytes(12);
      const ct = await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv as Uint8Array<ArrayBuffer>,
          additionalData: utf8(context) as Uint8Array<ArrayBuffer>,
        },
        cryptoKey,
        utf8(plaintext) as Uint8Array<ArrayBuffer>,
      );
      return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
    },
    async open(sealed, context) {
      if (sealed.startsWith("plain.")) return plainBox.open(sealed, context);
      const [version, iv, ct] = sealed.split(".");
      if (version !== "v1" || iv === undefined || ct === undefined)
        throw new ConsoleError("console.encryption_key_invalid", "A stored secret is not in a format Console knows.");
      try {
        const pt = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: fromBase64Url(iv) as Uint8Array<ArrayBuffer>,
            additionalData: utf8(context) as Uint8Array<ArrayBuffer>,
          },
          cryptoKey,
          fromBase64Url(ct) as Uint8Array<ArrayBuffer>,
        );
        return fromUtf8(new Uint8Array(pt));
      } catch (cause) {
        throw new ConsoleError(
          "console.encryption_key_invalid",
          "A stored secret does not decrypt under VIEWPORT_CONSOLE_ENCRYPTION_KEY (wrong key?).",
          { cause },
        );
      }
    },
  };
}

const plainBox: SecretBox = {
  encrypted: false,
  async seal(plaintext) {
    return `plain.${toBase64Url(utf8(plaintext))}`;
  },
  async open(sealed) {
    if (sealed.startsWith("v1."))
      throw new ConsoleError(
        "console.encryption_key_invalid",
        "This secret is encrypted; set VIEWPORT_CONSOLE_ENCRYPTION_KEY to the key it was stored with.",
      );
    if (!sealed.startsWith("plain."))
      throw new ConsoleError("console.encryption_key_invalid", "A stored secret is not in a format Console knows.");
    return fromUtf8(fromBase64Url(sealed.slice("plain.".length)));
  },
};
