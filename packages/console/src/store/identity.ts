import fs from "node:fs";
import path from "node:path";
import { ConsoleError } from "../errors.js";
import {
  createKeyIdentity,
  type IdentityRecord,
  type KeyIdentity,
  parseKeyIdentity,
  peerIdOf,
  serializeKeyIdentity,
} from "../pairing/keys.js";
import { readPrivateFile } from "./home.js";
import type { SecretBox } from "./secrets.js";

/** Console's identity: its X25519 key pair and the `peer_id` daemons know it by (DESIGN 4.1). */
export interface ConsoleIdentity extends KeyIdentity {
  readonly peerId: string;
}

/** Where the identity's private key lives. */
export interface IdentityVault {
  readonly kind: "keychain" | "file" | "memory";
  load(): Promise<IdentityRecord | undefined>;
  /** Store a new record. Never replaces an existing one (a racing creator reads the winner's). */
  create(record: IdentityRecord): Promise<void>;
  /** Replace the record (identity rotate). */
  replace(record: IdentityRecord): Promise<void>;
}

async function withPeerId(identity: KeyIdentity): Promise<ConsoleIdentity> {
  return Object.assign(identity, { peerId: await peerIdOf(identity.publicKey) }) as ConsoleIdentity;
}

/** Load the identity from `vault`, creating it on first start. */
export async function loadOrCreateIdentity(vault: IdentityVault): Promise<ConsoleIdentity> {
  const existing = await vault.load();
  if (existing) return withPeerId(await parse(existing));
  await vault.create(await serializeKeyIdentity(await createKeyIdentity()));
  const created = await vault.load();
  if (!created) throw new ConsoleError("console.identity_invalid", "The identity was created but cannot be read back.");
  return withPeerId(await parse(created));
}

/** A new identity replaces the old one (every daemon must be paired again). */
export async function rotateIdentity(vault: IdentityVault): Promise<ConsoleIdentity> {
  const identity = await createKeyIdentity();
  await vault.replace(await serializeKeyIdentity(identity));
  return withPeerId(identity);
}

async function parse(record: IdentityRecord): Promise<KeyIdentity> {
  try {
    return await parseKeyIdentity(record);
  } catch (cause) {
    throw new ConsoleError("console.identity_invalid", "Console's identity record is invalid.", { cause });
  }
}

/** In memory, for tests and embedded Consoles without a home. */
export function memoryVault(): IdentityVault {
  let record: IdentityRecord | undefined;
  return {
    kind: "memory",
    load: async () => record,
    create: async (r) => {
      record ??= r;
    },
    replace: async (r) => {
      record = r;
    },
  };
}

/**
 * `home/identity.json`: 0600, created without ever replacing an existing file, refused when group or world
 * readable (wire 5.1 rules). The private key is sealed under the encryption key when one is set.
 */
export function fileVault(home: string, box: SecretBox): IdentityVault {
  const file = path.join(home, "identity.json");
  const context = "viewport.console/v1 identity";
  const encode = async (r: IdentityRecord): Promise<string> =>
    `${JSON.stringify(box.encrypted ? { v: 1, public_key_b64: r.public_key_b64, private_key_sealed: await box.seal(r.private_key_b64, context) } : r)}\n`;
  const write = (content: string, flag: "wx" | "w") => {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600, flag: "w" });
    try {
      if (flag === "wx") fs.linkSync(temp, file);
      else fs.renameSync(temp, file);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  return {
    kind: "file",
    async load() {
      const text = readPrivateFile(file);
      if (text === undefined) return undefined;
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (typeof raw.private_key_sealed === "string") {
        return {
          v: 1,
          public_key_b64: String(raw.public_key_b64),
          private_key_b64: await box.open(raw.private_key_sealed, context),
        };
      }
      return raw as unknown as IdentityRecord;
    },
    async create(r) {
      write(await encode(r), "wx");
    },
    async replace(r) {
      write(await encode(r), "w");
    },
  };
}

/** One OS keychain entry through the optional `@napi-rs/keyring`, or undefined when there is no keychain. */
/**
 * One keychain entry, telling "no keychain on this system" apart from "a keychain that failed" (locked over SSH,
 * Secret Service not running). `absent`: the optional module is not installed or has no backend here.
 * `unavailable`: it is installed but reading failed, so the entry may exist and must not be assumed missing.
 */
export type KeychainProbe =
  | { state: "absent" }
  | { state: "unavailable"; cause: unknown }
  | { state: "ok"; entry: KeyringEntry; value: string | null };

export async function probeKeychain(
  service: string,
  account: string,
  open: (service: string, account: string) => Promise<KeyringEntry | undefined> = rawKeychainEntry,
): Promise<KeychainProbe> {
  let entry: KeyringEntry | undefined;
  try {
    entry = await open(service, account);
  } catch {
    return { state: "absent" };
  }
  if (!entry) return { state: "absent" };
  try {
    return { state: "ok", entry, value: (await entry.getPassword()) ?? null };
  } catch (cause) {
    return { state: "unavailable", cause };
  }
}

/** The keychain entry object without reading it (undefined when the module is not installed). */
export async function rawKeychainEntry(service: string, account: string): Promise<KeyringEntry | undefined> {
  try {
    const keyring = (await import("@napi-rs/keyring")) as unknown as {
      AsyncEntry: new (service: string, account: string) => KeyringEntry;
    };
    return new keyring.AsyncEntry(service, account);
  } catch {
    return undefined;
  }
}

export async function keychainEntry(service: string, account: string): Promise<KeyringEntry | undefined> {
  try {
    const keyring = (await import("@napi-rs/keyring")) as unknown as {
      AsyncEntry: new (service: string, account: string) => KeyringEntry;
    };
    const entry = new keyring.AsyncEntry(service, account);
    await entry.getPassword();
    return entry;
  } catch {
    return undefined;
  }
}

/** The slice of `@napi-rs/keyring` the vault uses. */
export interface KeyringEntry {
  getPassword(): Promise<string | null | undefined>;
  setPassword(password: string): Promise<void>;
  deletePassword?(): Promise<boolean>;
}

/** The keychain services Console stores a home's keys under (account: the home's absolute path). */
export const KEYCHAIN_SERVICES = ["viewport-console", "viewport-console-review"] as const;

/**
 * Remove a home's keys from the OS keychain (its identity and review key). Files are never touched. Returns the
 * services an entry was removed from; empty when there is no keychain or nothing was stored.
 */
export async function forgetKeychain(
  home: string,
  open: (service: string, account: string) => Promise<KeyringEntry | undefined> = keychainEntry,
): Promise<string[]> {
  const removed: string[] = [];
  for (const service of KEYCHAIN_SERVICES) {
    const entry = await open(service, path.resolve(home));
    if (entry?.deletePassword && (await entry.getPassword()) && (await entry.deletePassword())) removed.push(service);
  }
  return removed;
}

/**
 * The OS keychain through the optional `@napi-rs/keyring` (macOS Keychain, Secret Service on Linux). Resolves
 * `undefined` when the module or a keychain is not available, so callers fall back to the file vault.
 */
export async function keychainVault(
  home: string,
  open: (service: string, account: string) => Promise<KeyringEntry | undefined> = keychainEntry,
): Promise<IdentityVault | undefined> {
  const found = await open("viewport-console", path.resolve(home));
  if (!found) return undefined;
  const entry = found;
  return {
    kind: "keychain",
    async load() {
      const text = await entry.getPassword();
      if (!text) return undefined;
      try {
        return JSON.parse(text) as IdentityRecord;
      } catch (cause) {
        throw new ConsoleError("console.identity_invalid", "Console's identity in the OS keychain is not valid JSON.", {
          cause,
        });
      }
    },
    async create(r) {
      if (!(await entry.getPassword())) await entry.setPassword(JSON.stringify(r));
    },
    async replace(r) {
      await entry.setPassword(JSON.stringify(r));
    },
  };
}
