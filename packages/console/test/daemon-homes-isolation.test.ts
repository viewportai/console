import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { realDaemonHomesDir } from "../../../scripts/daemon-homes.mjs";

const HELPER = path.resolve(import.meta.dirname, "../../../scripts/daemon-homes.mjs");

/**
 * Test daemons register their homes in a per-run temp registry (test/support/daemon-homes-setup.ts), never in the
 * owner's ~/.viewport/daemon-homes, which every real daemon of theirs reads.
 */
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
/**
 * Whether the daemon these tests run against has the home registry (it reads VIEWPORT_DAEMON_HOMES_DIR). Daemons
 * before it register nothing, and the isolation env var is then harmless; the leak check still runs.
 */
function daemonHasRegistry(): boolean {
  let dir = path.dirname(createRequire(import.meta.url).resolve("@viewportai/daemon/server"));
  while (!fs.existsSync(path.join(dir, "package.json")) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const scan = (d: string): boolean =>
    fs.readdirSync(d, { withFileTypes: true }).some((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return e.name !== "node_modules" && scan(p);
      return /\.(c|m)?js$/.test(e.name) && fs.readFileSync(p, "utf8").includes("VIEWPORT_DAEMON_HOMES_DIR");
    });
  const dist = path.join(dir, "dist");
  return scan(fs.existsSync(dist) ? dist : dir);
}
const HAS_REGISTRY = daemonHasRegistry();

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

describe("the daemon home registry in tests", () => {
  it("points every test daemon at a temp registry, and a real daemon registers there, not in ~/.viewport", async () => {
    const dir = process.env.VIEWPORT_DAEMON_HOMES_DIR;
    expect(dir && path.isAbsolute(dir)).toBe(true);
    expect(path.relative(path.join(os.homedir(), ".viewport"), dir!).startsWith("..")).toBe(true);
    const real = list(realDaemonHomesDir());
    // The daemon home lives in the temp dir, never in the real $HOME.
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-registry-")));
    made.push(home);
    const supervisor = createTestSupervisor({
      runners: [],
      home,
      sandbox: { probe: () => ({ ok: true }), install: [] },
    } as never);
    const server = await serve(supervisor, { home, direct: { host: "127.0.0.1", port: 0 }, name: "registry" });
    try {
      const registered = list(dir!).map((name) => JSON.parse(fs.readFileSync(path.join(dir!, name), "utf8")).home);
      // The pinned daemon may predate the registry; then there is nothing to find, only nothing to leak.
      if (HAS_REGISTRY) expect(registered).toContain(home);
      expect(list(realDaemonHomesDir())).toEqual(real);
    } finally {
      await server.close();
      await supervisor.close();
    }
  });

  it("reports an entry that appeared in the real registry during a run, and removes only its own temp dir", () => {
    // A stand-in account home, so the real ~/.viewport is never touched.
    const account = fs.mkdtempSync(path.join(os.tmpdir(), "vp-account-"));
    made.push(account);
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      const h = await import(${JSON.stringify(HELPER)});
      const dir = h.isolateDaemonHomes();
      const real = h.realDaemonHomesDir();
      fs.mkdirSync(real, { recursive: true });
      fs.writeFileSync(path.join(real, "leaked.json"), "{}");
      const leaked = h.finishDaemonHomes();
      console.log(JSON.stringify({ leaked, removed: !fs.existsSync(dir), env: process.env.VIEWPORT_DAEMON_HOMES_DIR ?? null }));
    `;
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: account };
    delete env.VIEWPORT_DAEMON_HOMES_DIR;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
    expect(JSON.parse(out)).toEqual({ leaked: ["leaked.json"], removed: true, env: null });
  });
});
