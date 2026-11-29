import path from "node:path";
import type { Database } from "./db.js";
import { DEFAULT_HOME } from "./home.js";
import {
  fileVault,
  forgetKeychain,
  type IdentityVault,
  type KeyringEntry,
  keychainEntry,
  keychainVault,
} from "./identity.js";
import { REVIEW_KEY_CONTEXT } from "./review-key.js";
import type { SecretBox } from "./secrets.js";

export interface VaultChoiceOptions {
  /** Opens a keychain entry (tests inject one). Default: the OS keychain through `@napi-rs/keyring`. */
  keychain?: (service: string, account: string) => Promise<KeyringEntry | undefined>;
  /** The home that uses the keychain. Default `~/.viewport/console`. */
  defaultHome?: string;
}

/**
 * Where a home keeps its identity and review key (DESIGN 3.3). Only the default home uses the OS keychain. Any
 * other `--home` keeps both in files under that home (0600, sealed under `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set),
 * so a throwaway home leaves nothing behind when it is deleted. Keys an older Console put in the keychain for a
 * non-default home are moved into the home and removed from the keychain, so its pairings keep working.
 */
export async function chooseVault(
  home: string,
  db: Database,
  box: SecretBox,
  options: VaultChoiceOptions = {},
): Promise<IdentityVault> {
  const open = options.keychain ?? keychainEntry;
  const isDefault = path.resolve(home) === path.resolve(options.defaultHome ?? DEFAULT_HOME);
  if (isDefault) return (await keychainVault(home, open)) ?? fileVault(home, box);
  const files = fileVault(home, box);
  const old = await keychainVault(home, open);
  const record = await old?.load().catch(() => undefined);
  if (record) {
    if (!(await files.load())) await files.create(record);
    const review = await (await open("viewport-console-review", path.resolve(home)))?.getPassword();
    if (review && !db.get("SELECT value FROM meta WHERE key = 'review_key'"))
      db.run("INSERT INTO meta (key, value) VALUES ('review_key', ?)", await box.seal(review, REVIEW_KEY_CONTEXT));
    await forgetKeychain(home, open);
  }
  return files;
}
