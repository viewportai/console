import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let sessionCwd: string | undefined;
/**
 * A working directory for sessions started through Console's API in tests: an empty folder of its own under the OS
 * temp dir, removed when the process exits. Never `/tmp` or `/`: Console refuses a cwd that contains the folder it
 * runs from, and a checkout may live under `/tmp`.
 */
export function testSessionCwd(): string {
  if (sessionCwd) return sessionCwd;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-session-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  sessionCwd = dir;
  return dir;
}
