import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { Database } from "../src/store/db.js";
import { fileVault } from "../src/store/identity.js";
import { loadOrCreateReviewKey } from "../src/store/review-key.js";
import { secretBox } from "../src/store/secrets.js";

/** Regression tests for the final adversarial review: M5 (secrets at rest). */
describe("review: secrets at rest (M5)", () => {
  it("lists plaintext secrets, seals them on start once a key is set, and reports it truthfully", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-secrets-"));
    try {
      const plain = await createConsole({
        home,
        env: {},
        webRoot: false,
        identityVault: fileVault(home, await secretBox(undefined)),
      });
      const added = await plain.sources.add({ kind: "hitl", name: "refunds" });
      const store = await plain.sources.add({
        kind: "hitl_store",
        name: "store",
        dsn: "postgres://ro:hunter2@db.internal:5432/hitl",
      });
      expect(JSON.stringify(store.source.config)).not.toContain("hunter2");
      expect(store.source.config.dsn).toBe("postgres://***@db.internal:5432/hitl");
      expect(await plain.services.sources.storeTarget(store.source)).toContain("hunter2");
      await plain.services.inbox.pullHitlStatus(added.source.id, "apr_x"); // creates the review key
      const t = (await plain.services.auth.createToken("d", ["admin", "read"], { createdBy: "t" })).token;
      const doctor = async (app: typeof plain) =>
        (await (
          await app.fetch(
            new Request("http://127.0.0.1:7071/api/v1/doctor", { headers: { authorization: `Bearer ${t}` } }),
          )
        ).json()) as {
          secrets_encrypted: boolean;
          plaintext_secrets: string[];
        };
      const before = await doctor(plain);
      expect(before.secrets_encrypted).toBe(false);
      expect(before.plaintext_secrets.some((p) => p.startsWith("sources.secret"))).toBe(true);
      expect(before.plaintext_secrets.some((p) => p.endsWith("identity.json"))).toBe(true);
      await plain.close();

      const key = "c".repeat(64);
      const sealed = await createConsole({
        home,
        env: { VIEWPORT_CONSOLE_ENCRYPTION_KEY: key },
        webRoot: false,
        identityVault: fileVault(home, await secretBox(key)),
      });
      try {
        const after = await doctor(sealed);
        expect(after).toMatchObject({ secrets_encrypted: true, plaintext_secrets: [] });
        expect((await sealed.services.sources.hitl(added.source.id))?.secret).toMatch(/^whsec_/);
        expect(await sealed.services.sources.storeTarget(store.source)).toContain("hunter2");
        expect(fs.readFileSync(path.join(home, "identity.json"), "utf8")).toContain("private_key_sealed");
        expect(sealed.identity.peerId).toBeDefined();
      } finally {
        await sealed.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the review key in the keychain when there is one, moving a sealed copy over", async () => {
    const db = Database.open(":memory:");
    const box = await secretBox(undefined);
    const fromDb = await loadOrCreateReviewKey(db, box);
    const stored: { value?: string } = {};
    const keychain = {
      getPassword: async () => stored.value ?? null,
      setPassword: async (v: string) => {
        stored.value = v;
      },
    };
    const moved = await loadOrCreateReviewKey(db, box, keychain);
    expect(moved.publicKeyText).toBe(fromDb.publicKeyText);
    expect(db.get("SELECT value FROM meta WHERE key = 'review_key'")).toBeUndefined();
    expect((await loadOrCreateReviewKey(db, box, keychain)).publicKeyText).toBe(fromDb.publicKeyText);
    const fresh = await loadOrCreateReviewKey(Database.open(":memory:"), box, {
      getPassword: async () => null,
      setPassword: async () => {},
    });
    expect(fresh.publicKeyText).toMatch(/^whpk_/);
  });
});
