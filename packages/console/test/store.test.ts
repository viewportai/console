import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIdentity } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { isConsoleError } from "../src/errors.js";
import {
  createKeyIdentity,
  daemonIdOf,
  formatFingerprint,
  groupFingerprint,
  isCanonicalX25519,
  parseKeyIdentity,
  serializeKeyIdentity,
} from "../src/pairing/keys.js";
import { Database } from "../src/store/db.js";
import { assertSafeHome, ensureHome, HomeLock, readPrivateFile, resolveHome, tempRoots } from "../src/store/home.js";
import { fileVault, loadOrCreateIdentity, memoryVault, rotateIdentity } from "../src/store/identity.js";
import { secretBox } from "../src/store/secrets.js";

const homes: string[] = [];
/** A home outside the OS temp dir and the cwd, removed after each test. */
function scratchHome(): string {
  const dir = fs.mkdtempSync(path.join(os.homedir(), ".viewport-console-test-"));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("database", () => {
  it("migrates once and runs transactions", () => {
    const db = Database.open(":memory:");
    expect(db.version).toBe(3);
    db.migrate();
    expect(db.version).toBe(3);
    db.tx(() => db.run("INSERT INTO meta (key, value) VALUES (?, ?)", "a", "1"));
    expect(() =>
      db.tx(() => {
        db.run("INSERT INTO meta (key, value) VALUES (?, ?)", "b", "2");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.all("SELECT key FROM meta")).toEqual([{ key: "a" }]);
    db.close();
    db.close();
  });

  it("opens a file database in WAL mode", () => {
    const home = scratchHome();
    const db = Database.open(path.join(home, "console.db"));
    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    db.close();
  });

  it("reports a database it cannot open", () => {
    expect(() => Database.open("/nonexistent-dir/x/console.db")).toThrow(/Could not open/);
  });
});

describe("home", () => {
  it("resolves flag, then env, then the default", () => {
    expect(resolveHome({ home: "/a" })).toBe("/a");
    expect(resolveHome({ env: { VIEWPORT_CONSOLE_HOME: "/b" } })).toBe("/b");
    expect(resolveHome({ env: {} })).toBe(path.join(os.homedir(), ".viewport", "console"));
  });

  it("refuses a home inside the cwd or the temp dir, even through a symlink", () => {
    const cwd = scratchHome();
    expect(() => assertSafeHome(path.join(cwd, "sub", "home"), { cwd })).toThrow(/current working directory/);
    expect(() => assertSafeHome(path.join(os.tmpdir(), "x"), { cwd })).toThrow(/temp directory/);
    const other = scratchHome();
    fs.symlinkSync(cwd, path.join(other, "link"));
    expect(() => assertSafeHome(path.join(other, "link", "home"), { cwd })).toThrow(/current working directory/);
    expect(() => assertSafeHome(path.join(other, "home"), { cwd })).not.toThrow();
    expect(() => assertSafeHome(path.join(cwd, "x"), { cwd, allowUnsafeHome: true })).not.toThrow();
    // Every temp root the daemon lets agents write (its tempRoots): /tmp, /private/tmp on macOS, $TMPDIR.
    expect(() => assertSafeHome("/tmp/vpc-x", { cwd })).toThrow(/temp directory/);
    expect(() => assertSafeHome("/private/tmp/vpc-x", { cwd, platform: "darwin" })).toThrow(/temp directory/);
    const fakeTmp = path.join(other, "tmpdir");
    expect(() => assertSafeHome(path.join(fakeTmp, "h"), { cwd, env: { TMPDIR: fakeTmp } })).toThrow(/temp directory/);
    expect(() => assertSafeHome(path.join(fakeTmp, "h"), { cwd, env: {} })).not.toThrow();
    expect(tempRoots("darwin", {})).toEqual(expect.arrayContaining(["/tmp", "/private/tmp"]));
    expect(tempRoots("linux", {})).not.toContain("/private/tmp");
  });

  it("creates the home 0700 and tightens a loose one", () => {
    const home = path.join(scratchHome(), "h");
    ensureHome(home);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    fs.chmodSync(home, 0o755);
    ensureHome(home);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    const file = path.join(home, "f");
    fs.writeFileSync(file, "x");
    expect(() => ensureHome(file)).toThrow();
  });

  it("holds one exclusive lock and never steals it", () => {
    const home = scratchHome();
    const lock = HomeLock.acquire(home);
    try {
      HomeLock.acquire(home);
      expect.unreachable();
    } catch (error) {
      expect(isConsoleError(error, "console.home_locked")).toBe(true);
    }
    lock.release();
    HomeLock.acquire(home).release();
    expect(() => HomeLock.acquire(path.join(home, "missing"))).toThrow(/Could not create/);
  });

  it("refuses private files other users can read", () => {
    const home = scratchHome();
    const file = path.join(home, "secret");
    expect(readPrivateFile(file)).toBeUndefined();
    fs.writeFileSync(file, "x", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    expect(() => readPrivateFile(file)).toThrow(/chmod 600/);
    fs.chmodSync(file, 0o600);
    expect(readPrivateFile(file)).toBe("x");
    expect(() => readPrivateFile(home)).toThrow(/not a regular file/);
  });
});

describe("secrets", () => {
  it("seals with AES-256-GCM bound to a context", async () => {
    const box = await secretBox("a".repeat(64));
    expect(box.encrypted).toBe(true);
    const sealed = await box.seal("hunter2", "relay_token:vpd_x");
    expect(sealed).toMatch(/^v1\./);
    expect(await box.open(sealed, "relay_token:vpd_x")).toBe("hunter2");
    await expect(box.open(sealed, "relay_token:vpd_y")).rejects.toThrow(/wrong key/);
    await expect((await secretBox("b".repeat(64))).open(sealed, "relay_token:vpd_x")).rejects.toThrow();
    await expect(box.open("v2.x.y", "c")).rejects.toThrow(/format/);
    expect(await box.open(await (await secretBox(undefined)).seal("p", "c"), "c")).toBe("p");
  });

  it("accepts base64url keys and refuses weak ones", async () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    expect((await secretBox(key)).encrypted).toBe(true);
    await expect(secretBox("short")).rejects.toThrow(/32 random bytes/);
  });

  it("stores plaintext without a key and refuses to open encrypted secrets", async () => {
    const plain = await secretBox(undefined);
    expect(plain.encrypted).toBe(false);
    expect(await plain.open(await plain.seal("x", "c"), "c")).toBe("x");
    await expect(plain.open("v1.a.b", "c")).rejects.toThrow(/encrypted/);
    await expect(plain.open("junk", "c")).rejects.toThrow(/format/);
  });
});

describe("identity", () => {
  it("matches the daemon's fingerprints for its fixed test key", async () => {
    const daemon = await createIdentity({ privateKey: new Uint8Array(32).fill(0x42) });
    const id = await daemonIdOf(daemon.publicKey);
    expect(id).toMatch(/^vpd_[a-z2-7]{26}$/);
    expect(groupFingerprint(id)).toHaveLength(7);
    expect(formatFingerprint(id).split(" ")[0]).toBe(id.slice(0, 8));
    expect(groupFingerprint("nounderscore")).toEqual(["nounderscore"]);
  });

  it("refuses non-canonical keys", async () => {
    const key = new Uint8Array(32).fill(0xff);
    expect(isCanonicalX25519(key)).toBe(false);
    expect(isCanonicalX25519(new Uint8Array(31))).toBe(false);
    await expect(daemonIdOf(key)).rejects.toThrow(/canonical/);
  });

  it("round trips and refuses mismatched halves", async () => {
    const a = await createKeyIdentity();
    const b = await createKeyIdentity();
    const record = await serializeKeyIdentity(a);
    expect((await parseKeyIdentity(record)).publicKeyB64).toBe(a.publicKeyB64);
    const mixed = { ...record, public_key_b64: b.publicKeyB64 };
    await expect(parseKeyIdentity(mixed)).rejects.toThrow(/does not match/);
    await expect(parseKeyIdentity({ v: 2 })).rejects.toThrow(/identity record/);
  });

  it("creates once in memory and rotates", async () => {
    const vault = memoryVault();
    const first = await loadOrCreateIdentity(vault);
    expect(first.peerId).toMatch(/^vpp_/);
    expect((await loadOrCreateIdentity(vault)).peerId).toBe(first.peerId);
    const rotated = await rotateIdentity(vault);
    expect(rotated.peerId).not.toBe(first.peerId);
    expect((await loadOrCreateIdentity(vault)).peerId).toBe(rotated.peerId);
  });

  it("keeps identity.json 0600, sealed when a key is set, never replaced on create", async () => {
    const home = scratchHome();
    const box = await secretBox("c".repeat(64));
    const vault = fileVault(home, box);
    const identity = await loadOrCreateIdentity(vault);
    const file = path.join(home, "identity.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, "utf8")).toContain("private_key_sealed");
    await vault.create(await serializeKeyIdentity(await createKeyIdentity()));
    expect((await loadOrCreateIdentity(vault)).peerId).toBe(identity.peerId);
    const plainVault = fileVault(scratchHome(), await secretBox(undefined));
    const plain = await loadOrCreateIdentity(plainVault);
    expect((await loadOrCreateIdentity(plainVault)).peerId).toBe(plain.peerId);
    const rotated = await rotateIdentity(vault);
    expect((await loadOrCreateIdentity(vault)).peerId).toBe(rotated.peerId);
    fs.writeFileSync(file, JSON.stringify({ v: 1, public_key_b64: "x", private_key_b64: "y" }), { mode: 0o600 });
    await expect(loadOrCreateIdentity(vault)).rejects.toThrow(/invalid/);
  });
});

describe("migration 2 (retention by Console's clock)", () => {
  it("upgrades a version 1 database and keeps its ended sessions countable", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("../src/store/migrations.js");
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const dir = fsMod.mkdtempSync(pathMod.join(osMod.homedir(), ".vpc-mig-"));
    const file = pathMod.join(dir, "console.db");
    try {
      const raw = new DatabaseSync(file);
      raw.exec(MIGRATIONS[0]!);
      raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      raw.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 'then')");
      raw.exec(
        "INSERT INTO sessions (daemon_id, session_id, info, last_seq, status, tenant, created_at, ended_at, updated_at) VALUES ('d', 's', '{}', 1, 'exited', NULL, 'x', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
      );
      raw.close();
      const db = Database.open(file);
      expect(db.version).toBe(3);
      expect(db.get("SELECT ended_seen_at FROM sessions")).toEqual({ ended_seen_at: "2026-01-02T00:00:00.000Z" });
      db.close();
    } finally {
      fsMod.rmSync(dir, { recursive: true, force: true });
    }
  });
});
