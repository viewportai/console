import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HomeLock } from "../src/store/home.js";

/** Regression test for the final adversarial review: M7 (a crashed process never leaves a stale lock). */
describe("review: the home lock is released by the OS (M7)", () => {
  it("blocks while another process holds it, and frees itself when that process is killed", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-lock-"));
    try {
      // Another process takes the lock exactly as HomeLock does, then waits to be killed (no release runs).
      const holder = spawn(process.execPath, [
        "--no-warnings",
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(${JSON.stringify(path.join(home, "console.lock"))});
         db.exec("PRAGMA busy_timeout = 0; CREATE TABLE IF NOT EXISTS owner (pid INTEGER); PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
         process.stdout.write("locked\\n");
         setInterval(() => {}, 1000);`,
      ]);
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      expect(() => HomeLock.acquire(home)).toThrow(/Another Console owns/);
      holder.kill("SIGKILL");
      await new Promise((r) => holder.once("exit", r));
      const lock = HomeLock.acquire(home);
      lock.release();
      lock.release();
      // An old text lock file from an earlier version is replaced, not obeyed.
      fs.writeFileSync(path.join(home, "console.lock"), '{"pid":1}\n');
      HomeLock.acquire(home).release();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
