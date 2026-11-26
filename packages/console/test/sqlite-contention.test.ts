import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../src/store/db.js";
import { HomeLock } from "../src/store/home.js";

/**
 * CI on Node 22.13 (run 45753436349): `DatabaseSync.isOpen` does not exist there, so closing and releasing were
 * no-ops and the next open in the same process hit "database is locked"; and WAL was set before busy_timeout.
 */
describe("SQLite connections close, release, and wait out brief contention", () => {
  it("releases the home lock and closes the database for real, twice safely", () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-sqlite-"));
    try {
      const first = HomeLock.acquire(home);
      first.release();
      first.release();
      const second = HomeLock.acquire(home);
      second.release();
      const file = path.join(home, "console.db");
      const db = Database.open(file);
      db.close();
      db.close();
      // A closed connection holds nothing: an exclusive transaction on the same file succeeds at once.
      const other = Database.open(file);
      other.exec("BEGIN EXCLUSIVE; COMMIT");
      other.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("opens and migrates while another process briefly holds a write, instead of failing with SQLITE_BUSY", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-sqlite-"));
    const file = path.join(home, "console.db");
    try {
      Database.open(file).close();
      // Another process (the server, a CLI call) holds a write for 400 ms, then commits.
      const writer = spawn(process.execPath, [
        "--no-warnings",
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(${JSON.stringify(file)});
         db.exec("BEGIN IMMEDIATE");
         process.stdout.write("holding\\n");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);`,
      ]);
      await new Promise<void>((resolve) => writer.stdout.once("data", () => resolve()));
      const started = Date.now();
      const db = Database.open(file);
      db.exec("BEGIN IMMEDIATE; COMMIT");
      db.close();
      expect(Date.now() - started).toBeLessThan(5000);
      await new Promise((r) => writer.once("exit", r));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
