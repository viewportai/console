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

describe("moving keys out of an unreliable keychain", () => {
  it("never creates a new identity while the keychain fails, never deletes keys that differ from the home's", async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), ".vpc-vault2-"));
    try {
      const box = await secretBox(undefined);
      const home = path.join(root, "try");
      fs.mkdirSync(home, { mode: 0o700 });
      const store = new Map<string, string>();
      let up = true;
      const open = async (service: string, account: string): Promise<KeyringEntry> => {
        const key = `${service}|${account}`;
        return {
          getPassword: async () => {
            if (!up) throw new Error("keychain locked");
            return store.get(key) ?? null;
          },
          setPassword: async (v) => void store.set(key, v),
          deletePassword: async () => store.delete(key),
        };
      };
      // An older Console left identity A and a review key in the keychain for this non-default home.
      const a = await loadOrCreateIdentity(
        await chooseVault(home, Database.open(":memory:"), box, { keychain: open, defaultHome: home }),
      );
      store.set(`viewport-console-review|${home}`, "review-a");

      // Keychain locked: no identity file yet, so Console refuses instead of creating identity B.
      up = false;
      await expect(
        chooseVault(home, Database.open(":memory:"), box, { keychain: open, defaultHome: "/elsewhere" }),
      ).rejects.toMatchObject({
        code: "console.identity_invalid",
        details: { keychain: "unavailable" },
      });
      expect(fs.existsSync(path.join(home, "identity.json"))).toBe(false);

      // Keychain back: A moves home, then (and only then) leaves the keychain.
      up = true;
      const db = Database.open(":memory:");
      const vault = await chooseVault(home, db, box, { keychain: open, defaultHome: "/elsewhere" });
      expect((await loadOrCreateIdentity(vault)).peerId).toBe(a.peerId);
      expect([...store.keys()]).toEqual([]);

      // A different identity in the keychain than on file: keep both, fail loudly.
      const other = path.join(root, "other");
      fs.mkdirSync(other, { mode: 0o700 });
      const b = await loadOrCreateIdentity(
        await chooseVault(other, Database.open(":memory:"), box, { keychain: async () => undefined }),
      );
      store.set(`viewport-console|${other}`, JSON.stringify({ v: 1, public_key_b64: "AAAA", private_key_b64: "BBBB" }));
      await expect(
        chooseVault(other, Database.open(":memory:"), box, { keychain: open, defaultHome: "/elsewhere" }),
      ).rejects.toMatchObject({
        details: { conflict: "identity" },
      });
      expect(store.has(`viewport-console|${other}`)).toBe(true);
      expect(
        (
          await loadOrCreateIdentity(
            await chooseVault(other, Database.open(":memory:"), box, { keychain: async () => undefined }),
          )
        ).peerId,
      ).toBe(b.peerId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
