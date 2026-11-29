// Test isolation for the daemon's home registry. Every daemon that starts records its home in
// `~/.viewport/daemon-homes/` unless `$VIEWPORT_DAEMON_HOMES_DIR` points elsewhere, and test daemons must never write
// to the owner's real registry. Each runner that can start a daemon (vitest, `make examples`, the e2e fixture) calls
// `isolateDaemonHomes()` before any daemon starts and `finishDaemonHomes()` after the last one stops: the first
// points the variable at a fresh temp dir, the second removes that dir and returns any entry that appeared in the
// real registry during the run, so the runner can fail.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

const OWNER = "VIEWPORT_TEST_DAEMON_HOMES_OWNER";
const BEFORE = "VIEWPORT_TEST_DAEMON_HOMES_BEFORE";

/** The owner's real registry, which no test run may write to. */
export const realDaemonHomesDir = () => join(os.homedir(), ".viewport", "daemon-homes");

const entries = (dir) => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/**
 * Point `VIEWPORT_DAEMON_HOMES_DIR` at a fresh temp dir for this process and every child it starts. A value already
 * set (by a parent runner, or by you) is kept and left alone at the end.
 */
export function isolateDaemonHomes() {
  if (process.env.VIEWPORT_DAEMON_HOMES_DIR) return process.env.VIEWPORT_DAEMON_HOMES_DIR;
  const dir = mkdtempSync(join(os.tmpdir(), "vp-daemon-homes-"));
  process.env.VIEWPORT_DAEMON_HOMES_DIR = dir;
  process.env[OWNER] = String(process.pid);
  process.env[BEFORE] = JSON.stringify(entries(realDaemonHomesDir()));
  return dir;
}

/** Remove the temp registry this process made; return the real registry's entries that appeared meanwhile. */
export function finishDaemonHomes() {
  if (process.env[OWNER] !== String(process.pid)) return [];
  const before = new Set(JSON.parse(process.env[BEFORE] ?? "[]"));
  const dir = process.env.VIEWPORT_DAEMON_HOMES_DIR;
  if (dir) rmSync(dir, { recursive: true, force: true });
  delete process.env.VIEWPORT_DAEMON_HOMES_DIR;
  delete process.env[OWNER];
  delete process.env[BEFORE];
  return entries(realDaemonHomesDir()).filter((name) => !before.has(name));
}

/** The message a runner fails with when a test daemon wrote to the real registry. */
export const leakMessage = (leaked) =>
  `A test daemon registered its home in your real ${realDaemonHomesDir()} (${leaked.join(", ")}). ` +
  "Every daemon a test starts must inherit VIEWPORT_DAEMON_HOMES_DIR. Remove those files by exact name once their homes are gone.";
