import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionInfo } from "@viewportai/daemon/protocol";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/daemons/session-store.js";
import { Database } from "../src/store/db.js";
import { readPrivateFile } from "../src/store/home.js";
import { type KeyringEntry, loadOrCreateIdentity } from "../src/store/identity.js";
import { loadOrCreateReviewKey } from "../src/store/review-key.js";
import { secretBox } from "../src/store/secrets.js";
import { chooseVault } from "../src/store/vault-choice.js";
import { testSessionCwd } from "../src/testing/session-cwd.js";

function keychain(failing: Set<string>, store = new Map<string, string>()) {
  return {
    store,
    open: async (service: string, account: string): Promise<KeyringEntry> => {
      const key = `${service}|${account}`;
      return {
        getPassword: async () => {
          if (failing.has(service)) throw new Error("denied");
          return store.get(key) ?? null;
        },
        setPassword: async (v) => void store.set(key, v),
        deletePassword: async () => store.delete(key),
      };
    },
  };
}

describe("a keychain that reads the identity but not the review key", () => {
  it("refuses to start rather than let a new review key be minted", async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), ".vpc-n1-"));
    try {
      const box = await secretBox(undefined);
      const home = path.join(root, "h");
      fs.mkdirSync(home, { mode: 0o700 });
      const kc = keychain(new Set());
      await loadOrCreateIdentity(
        await chooseVault(home, Database.open(":memory:"), box, { keychain: kc.open, defaultHome: home }),
      );
      kc.store.set(`viewport-console-review|${home}`, "review-a");
      const denied = keychain(new Set(["viewport-console-review"]), kc.store);
      const db = Database.open(":memory:");
      await expect(
        chooseVault(home, db, box, { keychain: denied.open, defaultHome: "/elsewhere" }),
      ).rejects.toMatchObject({
        code: "console.identity_invalid",
        details: { keychain: "unavailable" },
      });
      expect(db.get("SELECT value FROM meta WHERE key = 'review_key'")).toBeUndefined();
      expect(kc.store.has(`viewport-console-review|${home}`)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never mints a review key when the keychain read fails", async () => {
    const db = Database.open(":memory:");
    const failing = { getPassword: async () => Promise.reject(new Error("denied")), setPassword: async () => {} };
    await expect(loadOrCreateReviewKey(db, await secretBox(undefined), failing)).rejects.toMatchObject({
      code: "console.identity_invalid",
    });
    expect(db.get("SELECT value FROM meta WHERE key = 'review_key'")).toBeUndefined();
  });

  it("reports a keychain entry that is not JSON as an invalid identity", async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), ".vpc-n1b-"));
    try {
      const home = path.join(root, "h");
      fs.mkdirSync(home, { mode: 0o700 });
      const kc = keychain(new Set());
      kc.store.set(`viewport-console|${home}`, "{not json");
      await expect(
        chooseVault(home, Database.open(":memory:"), await secretBox(undefined), {
          keychain: kc.open,
          defaultHome: "/elsewhere",
        }),
      ).rejects.toMatchObject({ code: "console.identity_invalid" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a FIFO where a private file should be", () => {
  it("is refused at once instead of blocking the server", () => {
    const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpc-n2-"));
    try {
      const fifo = path.join(dir, "token");
      execFileSync("mkfifo", ["-m", "600", fifo]);
      const started = Date.now();
      expect(() => readPrivateFile(fifo)).toThrow(/not a regular file/);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a session that ends and then runs again", () => {
  it("is not pruned by the time it was first seen ended", () => {
    const db = Database.open(":memory:");
    let now = "2026-01-01T00:00:00.000Z";
    const store = new SessionStore(db, () => now);
    const info = (last_seq: number, ended: boolean) =>
      ({
        id: "ses_00000000000000000000000001",
        runner: "agent",
        cwd: testSessionCwd(),
        status: ended ? "exited" : "running",
        created_at: now,
        ...(ended ? { ended_at: now } : {}),
        last_seq,
        pending_approvals: [],
      }) as SessionInfo;
    store.apply("d", info(1, true));
    now = "2026-03-01T00:00:00.000Z";
    store.apply("d", info(2, false)); // resumed: running again
    expect(store.prune("2026-02-01T00:00:00.000Z")).toEqual([]);
    expect(store.get("d", "ses_00000000000000000000000001")).toBeDefined();
  });
});
