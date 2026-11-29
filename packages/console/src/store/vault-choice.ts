import path from "node:path";
import { ConsoleError } from "../errors.js";
import type { IdentityRecord } from "../pairing/keys.js";
import type { Database } from "./db.js";
import { DEFAULT_HOME } from "./home.js";
import {
  fileVault,
  type IdentityVault,
  type KeyringEntry,
  keychainEntry,
  keychainVault,
  probeKeychain,
  rawKeychainEntry,
} from "./identity.js";
import { REVIEW_KEY_CONTEXT } from "./review-key.js";
import type { SecretBox } from "./secrets.js";

export interface VaultChoiceOptions {
  /**
   * Opens a keychain entry without reading it (tests inject one); undefined means no keychain module. Default: the
   * OS keychain through `@napi-rs/keyring`.
   */
  keychain?: (service: string, account: string) => Promise<KeyringEntry | undefined>;
  /** The home that uses the keychain. Default `~/.viewport/console`. */
  defaultHome?: string;
}

const IDENTITY_SERVICE = "viewport-console";
const REVIEW_SERVICE = "viewport-console-review";

/**
 * Where a home keeps its identity and review key (DESIGN 3.3). Only the default home uses the OS keychain. Any
 * other `--home` keeps both in files under that home (0600, sealed under `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set),
 * so a throwaway home leaves nothing behind when it is deleted.
 *
 * An older Console kept a non-default home's keys in the keychain too. Those move into the home, and the keychain
 * copies are deleted only after the files hold exactly the same keys. A keychain that is installed but failing is
 * never read as "no entry": with no identity file yet, Console refuses to start rather than create a new identity
 * that would orphan the one in the keychain (and every pairing and HITL gate that trusts it).
 */
export async function chooseVault(
  home: string,
  db: Database,
  box: SecretBox,
  options: VaultChoiceOptions = {},
): Promise<IdentityVault> {
  const account = path.resolve(home);
  const isDefault = account === path.resolve(options.defaultHome ?? DEFAULT_HOME);
  if (isDefault) {
    const open = options.keychain ? keychainFromRaw(options.keychain) : keychainEntry;
    return (await keychainVault(home, open)) ?? fileVault(home, box);
  }
  const files = fileVault(home, box);
  const raw = options.keychain ?? rawKeychainEntry;
  const identity = await probeKeychain(IDENTITY_SERVICE, account, raw);
  const onFile = await files.load();
  if (identity.state === "absent") return files;
  if (identity.state === "unavailable") {
    if (onFile) return files; // keys are already home; the keychain copy, if any, is left alone
    throw new ConsoleError(
      "console.identity_invalid",
      `The OS keychain could not be read, and ${home} has no identity file yet. An older Console may have kept this home's identity in the keychain; creating a new one would break its pairings. Unlock the keychain (for example from a desktop session) and start Console again.`,
      { details: { home, keychain: "unavailable" }, cause: identity.cause },
    );
  }
  if (identity.value === null) return files; // nothing in the keychain for this home
  const record = parseKeychainRecord(identity.value, home);
  if (onFile && onFile.public_key_b64 !== record.public_key_b64)
    throw new ConsoleError(
      "console.identity_invalid",
      `${home} has an identity file and the OS keychain holds a different identity for it. Console keeps both and will not choose: move one aside (identity.json, or the keychain entry "${IDENTITY_SERVICE}" for ${account}) and start again.`,
      { details: { home, conflict: "identity" } },
    );
  if (!onFile) await files.create(record);

  const review = await probeKeychain(REVIEW_SERVICE, account, raw);
  if (review.state === "unavailable") {
    // The identity moved, but the review key could not be read: with none at home either, a new one would be
    // minted at the first HITL source and every gate would reject its answers. Refuse until the keychain reads.
    if (!db.get("SELECT value FROM meta WHERE key = 'review_key'"))
      throw new ConsoleError(
        "console.identity_invalid",
        `The OS keychain could not read this home's review key, and ${home} has none yet. Unlock the keychain and start Console again; it will not create a new review key, which would make every HITL gate reject its answers.`,
        { details: { home, keychain: "unavailable" }, cause: review.cause },
      );
    return files;
  }
  const reviewValue = review.state === "ok" ? review.value : null;
  if (reviewValue !== null) {
    const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'review_key'");
    if (!row)
      db.run("INSERT INTO meta (key, value) VALUES ('review_key', ?)", await box.seal(reviewValue, REVIEW_KEY_CONTEXT));
    else if ((await box.open(row.value, REVIEW_KEY_CONTEXT)) !== reviewValue)
      throw new ConsoleError(
        "console.identity_invalid",
        `${home} has a review key and the OS keychain holds a different one for it. Console keeps both and will not choose: move one aside and start again.`,
        { details: { home, conflict: "review_key" } },
      );
  }

  // Delete the keychain copies only once the home holds the very same keys.
  const nowOnFile = await files.load();
  const rowNow = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'review_key'");
  const reviewHome = rowNow ? await box.open(rowNow.value, REVIEW_KEY_CONTEXT) : null;
  if (nowOnFile?.public_key_b64 === record.public_key_b64 && (reviewValue === null || reviewHome === reviewValue)) {
    if (identity.entry.deletePassword) await identity.entry.deletePassword();
    if (reviewValue !== null && review.state === "ok" && review.entry.deletePassword)
      await review.entry.deletePassword();
  }
  return files;
}

/** A keychain entry's identity record, or a clear error when it is not one. */
function parseKeychainRecord(value: string, home: string): IdentityRecord {
  try {
    const record = JSON.parse(value) as IdentityRecord;
    if (typeof record?.public_key_b64 !== "string" || typeof record.private_key_b64 !== "string") throw new Error();
    return record;
  } catch {
    throw new ConsoleError(
      "console.identity_invalid",
      `The OS keychain entry for ${home} is not a Console identity. Remove it (viewport-console forget --home ${home}) only if you no longer need it.`,
      { details: { home } },
    );
  }
}

/** A `keychainEntry`-shaped opener (entry or undefined, read once) from a raw opener. */
function keychainFromRaw(raw: (service: string, account: string) => Promise<KeyringEntry | undefined>) {
  return async (service: string, account: string) => {
    const probe = await probeKeychain(service, account, raw);
    return probe.state === "ok" ? probe.entry : undefined;
  };
}
