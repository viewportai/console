import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../src/store/db.js";
import { type KeyringEntry, loadOrCreateIdentity } from "../src/store/identity.js";
import { secretBox } from "../src/store/secrets.js";
import { chooseVault } from "../src/store/vault-choice.js";

function fakeKeychain() {
  const store = new Map<string, string>();
  const open = async (service: string, account: string): Promise<KeyringEntry> => {
    const key = `${service}|${account}`;
    return {
      getPassword: async () => store.get(key) ?? null,
      setPassword: async (v) => void store.set(key, v),
      deletePassword: async () => store.delete(key),
    };
  };
  return { store, open };
}

/** Only the default home uses the keychain; a throwaway --home keeps its keys in files and leaves nothing behind. */
describe("where a home keeps its keys", () => {
  it("uses files for a non-default home, the keychain for the default one, and moves old keychain entries home", async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), ".vpc-vault-"));
    try {
      const box = await secretBox(undefined);
      const kc = fakeKeychain();
      const defaultHome = path.join(root, "default");
      const throwaway = path.join(root, "try");
      fs.mkdirSync(defaultHome, { mode: 0o700 });
      fs.mkdirSync(throwaway, { mode: 0o700 });

      const def = await chooseVault(defaultHome, Database.open(":memory:"), box, { keychain: kc.open, defaultHome });
      expect(def.kind).toBe("keychain");

      const fresh = await chooseVault(throwaway, Database.open(":memory:"), box, { keychain: kc.open, defaultHome });
      expect(fresh.kind).toBe("file");
      await loadOrCreateIdentity(fresh);
      expect([...kc.store.keys()].some((k) => k.endsWith(`|${throwaway}`))).toBe(false);

      // An older Console stored this home's keys in the keychain: they move into the home and leave the keychain.
      const old = path.join(root, "old");
      fs.mkdirSync(old, { mode: 0o700 });
      const legacy = await chooseVault(old, Database.open(":memory:"), box, { keychain: kc.open, defaultHome: old });
      const identity = await loadOrCreateIdentity(legacy);
      kc.store.set(`viewport-console-review|${old}`, "pkcs8-review-key");
      const db = Database.open(":memory:");
      const moved = await chooseVault(old, db, box, { keychain: kc.open, defaultHome });
      expect(moved.kind).toBe("file");
      expect((await loadOrCreateIdentity(moved)).peerId).toBe(identity.peerId);
      expect(db.get("SELECT value FROM meta WHERE key = 'review_key'")).toBeDefined();
      expect([...kc.store.keys()].some((k) => k.endsWith(`|${old}`))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
