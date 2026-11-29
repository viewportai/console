import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/main.js";
import { createConsole } from "../src/console.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { memoryVault } from "../src/store/identity.js";
import { until } from "../src/testing/index.js";

/**
 * DESIGN 11 row 1, outsider round 3 B1: an agent that can write the current folder plants
 * `.viewport/evals/runs -> <Console home>` (a symlink needs no read access to its target). Console must never
 * register or serve a source that overlaps a directory holding keys, at registration or on any later read.
 */
const made: string[] = [];
const scratch = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), prefix)));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function consoleWithFileKey(env: Record<string, string> = {}) {
  const home = scratch(".vpc-src-home-");
  // A file identity, as a non-default home keeps it: the file the attack went after.
  const app = await createConsole({ home, env, webRoot: false, network: inProcessNetwork() });
  const reader = (await app.services.auth.createToken("reader", ["read"], { createdBy: "t" })).token;
  const get = (p: string) =>
    app.fetch(new Request(`http://127.0.0.1:7071${p}`, { headers: { authorization: `Bearer ${reader}` } }));
  return { app, home, get };
}

describe("an agent-planted symlink to Console's home", () => {
  it("is not registered by serve, refused when added, and the home's keys are never served", async () => {
    const { app, home, get } = await consoleWithFileKey();
    try {
      expect(fs.existsSync(path.join(home, "identity.json"))).toBe(true);
      const project = scratch(".vpc-src-project-");
      fs.mkdirSync(path.join(project, ".viewport", "evals"), { recursive: true });
      fs.symlinkSync(home, path.join(project, ".viewport", "evals", "runs"));
      fs.symlinkSync(path.join(home, "console.db"), path.join(project, ".viewport", "receipts.jsonl"));

      await expect(
        app.sources.add({ kind: "evals", dir: path.join(project, ".viewport", "evals", "runs") }),
      ).rejects.toMatchObject({ code: "console.invalid_request", details: { reason: "source_symlink" } });
      await expect(
        app.sources.add({ kind: "receipts", path: path.join(project, ".viewport", "receipts.jsonl") }),
      ).rejects.toMatchObject({ details: { reason: "source_symlink" } });
      // Named directly, the home itself is refused too.
      await expect(app.sources.add({ kind: "evals", dir: home })).rejects.toMatchObject({
        details: { reason: "source_protected" },
      });
      expect(app.sources.list()).toEqual([]);
      const listed = (await (await get("/api/v1/sources?kind=evals")).json()) as { sources: unknown[] };
      expect(listed.sources).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("serve adds nothing from the current folder", async () => {
    const home = scratch(".vpc-src-serve-");
    const project = scratch(".vpc-src-project-");
    fs.mkdirSync(path.join(project, ".viewport", "evals"), { recursive: true });
    fs.symlinkSync(home, path.join(project, ".viewport", "evals", "runs"));
    let stop: () => void = () => {};
    const lines: string[] = [];
    const io: CliIO = {
      out: (l) => lines.push(l),
      err: () => {},
      env: {},
      cwd: project,
      consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault(), port: 0, webRoot: false },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    };
    const running = runCli(["--home", home, "--no-pair", "--no-open"], io);
    await until(() => (lines.some((l) => l.startsWith("Sign in:")) ? true : undefined));
    const listed: string[] = [];
    expect(await runCli(["--home", home, "sources", "--json"], { ...io, out: (l) => listed.push(l) })).toBe(0);
    // Only Console's own receipt chain: nothing from the folder.
    expect((JSON.parse(listed.join("\n")) as { id: string }[]).map((x) => x.id)).toEqual(["console"]);
    stop();
    expect(await running).toBe(0);
  });
});

describe("source roots that overlap a key directory", () => {
  it("refuses a parent of Console's home, a root inside the daemon home, and a local daemon's deny roots", async () => {
    const daemonHome = scratch(".vpd-src-");
    fs.mkdirSync(path.join(daemonHome, "runs"));
    const { app, home } = await consoleWithFileKey({ VIEWPORT_HOME: daemonHome });
    try {
      await expect(app.sources.add({ kind: "trajectories", dir: path.dirname(home) })).rejects.toMatchObject({
        details: { reason: "source_protected", protected: home },
      });
      await expect(app.sources.add({ kind: "evals", dir: path.join(daemonHome, "runs") })).rejects.toMatchObject({
        details: { reason: "source_protected", protected: daemonHome },
      });
      await expect(app.sources.add({ kind: "evals", dir: os.homedir() })).rejects.toMatchObject({
        details: { reason: "source_protected" },
      });
    } finally {
      await app.close();
    }

    // A root the local daemon lists in hello.isolation (here a viewer-like key store) is refused as well.
    const keyStore = scratch(".vpv-src-");
    const home2 = scratch(".vpc-src-home-");
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { isolation: [home2, keyStore] });
    await network.add(daemon);
    network.setLocal(daemon);
    const app2 = await createConsole({
      home: home2,
      env: { VIEWPORT_CONSOLE_HOME: home2 },
      network,
      identityVault: memoryVault(),
      webRoot: false,
    });
    try {
      await app2.daemons.pairLocal();
      await expect(app2.sources.add({ kind: "evals", dir: keyStore })).rejects.toMatchObject({
        details: { reason: "source_protected", protected: keyStore },
      });
    } finally {
      await app2.close();
      await daemon.close();
    }
  });

  it("catches a root swapped for a symlink after registration, on every read", async () => {
    const { app, home, get } = await consoleWithFileKey();
    try {
      const results = scratch(".vpc-src-results-");
      fs.writeFileSync(path.join(results, "run.json"), "{}");
      const evals = (await app.sources.add({ kind: "evals", dir: results })).source;
      expect((await get(`/api/v1/sources/${evals.id}/files/run.json`)).status).toBe(200);

      const runs = scratch(".vpc-src-runs-");
      const trajectories = (await app.sources.add({ kind: "trajectories", dir: runs })).source;
      const receiptsDir = scratch(".vpc-src-receipts-");
      const receiptsFile = path.join(receiptsDir, "receipts.jsonl");
      fs.writeFileSync(receiptsFile, "");
      const receipts = (await app.sources.add({ kind: "receipts", path: receiptsFile })).source;

      // The agent swaps each root for a link to Console's home.
      for (const root of [results, runs]) {
        fs.rmSync(root, { recursive: true });
        fs.symlinkSync(home, root);
      }
      fs.rmSync(receiptsFile);
      fs.symlinkSync(path.join(home, "identity.json"), receiptsFile);

      const file = await get(`/api/v1/sources/${evals.id}/files/identity.json`);
      expect(file.status).toBe(403);
      expect(await file.json()).toMatchObject({
        code: "console.forbidden",
        details: { reason: "source_root_changed" },
      });
      expect(() => app.services.sources.root(trajectories)).toThrow(/symbolic link/);
      const chain = await get(`/api/v1/sources/${receipts.id}/receipts`);
      expect(chain.status).toBe(403);
      // A parent component swapped instead: the stored path itself is no link, but now resolves elsewhere.
      const parent = scratch(".vpc-src-parent-");
      const inner = path.join(parent, "results");
      fs.mkdirSync(inner);
      const nested = (await app.sources.add({ kind: "evals", dir: inner, name: "nested" })).source;
      const elsewhere = scratch(".vpc-src-elsewhere-");
      fs.mkdirSync(path.join(elsewhere, "results"));
      fs.writeFileSync(path.join(elsewhere, "results", "secret.json"), "{}");
      fs.rmSync(parent, { recursive: true });
      fs.symlinkSync(elsewhere, parent);
      const swapped = await get(`/api/v1/sources/${nested.id}/files/secret.json`);
      expect(swapped.status).toBe(403);
      expect(await swapped.json()).toMatchObject({ message: expect.stringMatching(/resolves elsewhere/) });
    } finally {
      await app.close();
    }
  });
});
