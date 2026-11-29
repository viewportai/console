import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@viewportai/daemon/server";
import { callTool, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/main.js";
import { createConsole } from "../src/console.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { memoryVault } from "../src/store/identity.js";
import { until } from "../src/testing/index.js";
import "../src/testing/vitest.js";
import { testSessionCwd } from "../src/testing/session-cwd.js";

const made: string[] = [];
const scratch = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), prefix));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function io(overrides: Partial<CliIO> = {}): CliIO & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    out: (l) => lines.push(l),
    err: (l) => errors.push(l),
    env: {},
    cwd: os.homedir(),
    ...overrides,
  };
}

describe("viewport-console CLI", () => {
  it("runs admin commands against the home when no server is running", async () => {
    const home = scratch(".vpc-cli-");
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [fakeRunner("agent", [say("hi"), exit(0)])] }), {
      name: "box",
    });
    await network.add(daemon);
    const vault = memoryVault();
    const base = { consoleOptions: { network, identityVault: vault } };
    const run = async (...args: string[]) => {
      const out = io(base);
      const code = await runCli(["--home", home, ...args], out);
      return { code, out };
    };
    expect((await run("help")).out.lines[0]).toContain("viewport-console");
    expect((await run("daemons")).out.lines[0]).toContain("No paired daemons");
    const { link } = await daemon.offer();
    const paired = await run("pair", link);
    expect(paired.code).toBe(0);
    expect(paired.out.lines[0]).toMatch(/^Paired box\s+vpd_/);
    expect(fs.statSync(path.join(home, "cli-token")).mode & 0o777).toBe(0o600);
    const listed = await run("daemons", "--json");
    const [record] = JSON.parse(listed.out.lines.join("\n")) as { daemon_id: string }[];
    const added = await run(
      "sources",
      "add",
      "hitl",
      "--name",
      "refunds",
      "--reply-url",
      "http://127.0.0.1:3000/hitl/console",
    );
    expect(added.out.lines.join("\n")).toMatch(/VIEWPORT_HITL_CONSOLE_URL=http:\/\/hsrc_/);
    expect((await run("sources")).out.lines.some((l) => l.includes("refunds"))).toBe(true);
    expect((await run("sources", "add", "nope")).code).toBe(2);
    // Outside Console's home: a source inside it is refused (it holds keys).
    const trajectoriesDir = scratch(".vpc-cli-runs-");
    expect((await run("sources", "add", "trajectories", home, "--name", "keys")).code).toBe(1);
    const traj = await run("sources", "add", "trajectories", trajectoriesDir, "--name", "runs");
    expect(traj.code).toBe(0);
    expect(traj.out.lines[0]).toMatch(/^\S+\s+trajectories\s+runs$/);
    const token = await run("tokens", "add", "ci", "--scopes", "read,control");
    expect(token.out.lines[0]).toMatch(/^vct_ci_/);
    expect((await run("tokens")).out.lines.join("\n")).toContain("ci");
    expect((await run("tokens", "rm", "ci")).out.lines[0]).toBe("Revoked.");
    expect((await run("receipts")).out.lines[0]).toMatch(/^Verified \d+ entries/);
    expect((await run("receipts", "anchor")).out.lines[0]).toMatch(/^sha256:/);
    expect((await run("identity")).out.lines[0]).toMatch(/^vpp_/);
    expect((await run("identity", "rotate")).code).toBe(2);
    expect((await run("doctor")).out.lines[0]).toContain(home);
    expect((await run("open", "--no-open")).out.lines[0]).toMatch(/\/login#t=/);
    // `open` prints the single-use link; it opens a browser only for a person at a terminal, and not with --no-open.
    const opened: string[] = [];
    const openWith = async (interactive: boolean, ...args: string[]) => {
      const out = io({ ...base, interactive, open: (url: string) => opened.push(url) });
      expect(await runCli(["--home", home, "open", ...args], out)).toBe(0);
      return out.lines[0];
    };
    await openWith(false);
    await openWith(true, "--no-open");
    expect(opened).toEqual([]);
    expect(await openWith(true)).toMatch(/^Opened a single-use sign-in link in your browser/);
    expect(opened).toHaveLength(1);
    expect((await run("daemons", "rm", record!.daemon_id)).out.lines[0]).toBe("Removed.");
    const bad = await run("daemons", "rm", record!.daemon_id);
    expect(bad.code).toBe(1);
    expect(bad.out.errors[0]).toContain("console.not_found");
    expect((await run("frobnicate")).code).toBe(2);
    expect((await run("--bogus")).code).toBe(2);
    expect((await run("down")).out.lines[0]).toBe("Console is not running.");
    expect((await run("logs")).out.lines[0]).toBe("No logs yet.");
    await daemon.close();
  });

  it("never writes a sign-in link when serving for `up` (its output is console.log)", async () => {
    const home = scratch(".vpc-nolink-");
    let stop: () => void = () => {};
    const out = io({
      consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault(), port: 0 },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    const running = runCli(["--home", home, "serve", "--no-link", "--no-pair", "--no-sources"], out);
    await until(() => out.lines.some((l) => l.startsWith("Sign in:")) || undefined);
    expect(out.lines.join("\n")).not.toMatch(/login#t=/);
    expect(out.lines).toContain("Sign in: run `viewport-console open`.");
    stop();
    expect(await running).toBe(0);
  });

  it("serves in the foreground, pairs the local daemon, adds default sources and prints a sign-in link", async () => {
    const home = scratch(".vpc-serve-");
    const cwd = scratch(".vpc-cwd-");
    fs.mkdirSync(path.join(cwd, ".viewport", "evals", "runs"), { recursive: true });
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { name: "local-box" });
    await network.add(daemon);
    network.setLocal(daemon);
    let stop: () => void = () => {};
    // The home the daemon hides: $VIEWPORT_CONSOLE_HOME (a bare --home elsewhere is refused, see home-guard.test).
    const out = io({
      cwd,
      env: { VIEWPORT_CONSOLE_HOME: home },
      consoleOptions: { network, identityVault: memoryVault(), port: 0 },
      open: () => {},
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    const running = runCli([], out);
    await until(() => out.lines.some((l) => l.startsWith("Sign in:")) || undefined);
    expect(out.lines.find((l) => l.startsWith("Sign in:"))).toMatch(/^Sign in: http/);
    expect(out.lines[0]).toMatch(/^Viewport Console\s+http:\/\/127\.0\.0\.1:\d+/);
    expect(out.lines.some((l) => l.startsWith("Paired this machine's daemon  local-box"))).toBe(true);
    // A results dir in the current folder is never registered by serve (an agent could plant a symlink there).
    expect(out.lines.join("\n")).not.toMatch(/Showing/);
    expect(fs.existsSync(path.join(home, "server.json"))).toBe(true);
    // A second CLI invocation talks to the running server over HTTP.
    const second = io();
    expect(await runCli(["--home", home, "daemons"], second)).toBe(0);
    expect(second.lines[0]).toContain("online");
    const listed = io();
    expect(await runCli(["--home", home, "sources"], listed)).toBe(0);
    expect(listed.lines.join("\n")).not.toMatch(/evals/);
    stop();
    expect(await running).toBe(0);
    expect(fs.existsSync(path.join(home, "server.json"))).toBe(false);
    await daemon.close();
  });
});

describe("the real daemon network (serve over Direct, the local socket)", () => {
  it("pairs from a link over Direct, streams, answers an approval, and reconnects after a restart", async () => {
    const supervisor = createTestSupervisor({
      runners: [
        fakeRunner("agent", [
          say("checking"),
          callTool("Bash", { command: "ls" }, { approval: true }),
          say("done"),
          exit(0),
        ]),
      ],
    });
    const server = await serve(supervisor, {
      socket: false,
      direct: { host: "127.0.0.1", port: 0 },
      name: "real-box",
      clock: supervisor.clock,
    });
    const app = await createConsole({
      home: false,
      identityVault: memoryVault(),
      env: {},
      port: 0,
      webRoot: false,
      clock: supervisor.clock,
    });
    try {
      const offer = await server.pair({ role: "controller", directUrl: server.directUrl! });
      const preview = await app.daemons.preview(offer.link);
      expect(preview.targets.direct).toBe(server.directUrl);
      const paired = await app.daemons.pair(offer.link);
      const id = paired.daemon.daemon_id;
      expect(server.peers()[0]?.peer_id).toBe(app.identity.peerId);
      await until(() => app.services.hub.isOnline(id) || undefined);
      const session = await supervisor.start("agent" as never, { cwd: testSessionCwd() } as never);
      await until(() => app.services.inbox.list(app.services.system, { status: "pending" })[0]);
      const item = app.services.inbox.list(app.services.system, { status: "pending" })[0]!;
      const result = await app.services.inbox.answer(item.key, app.services.system, {
        answer: "approve",
        digest: item.digest,
      });
      expect(result.outcome).toBe("decided");
      expect((await session.result()).status).toBe("exited");
      const release = app.services.hub.watch(id, session.id);
      await until(
        () => app.services.cache.cursor(id, session.id).contiguous_through === session.info.last_seq || undefined,
      );
      release();
      expect(app.services.registry.get(id)?.last_target).toBe("direct");
      expect((await app.daemons.remove(id)).left).toBe(true);
      expect(server.peers()).toEqual([]);
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
    }
  });

  it("pairs the daemon on this machine over its local socket (flow C)", async () => {
    const daemonHome = scratch(".vpd-");
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, {
      home: daemonHome,
      direct: { host: "127.0.0.1", port: 0 },
      name: "this-machine",
    });
    const app = await createConsole({
      home: false,
      identityVault: memoryVault(),
      env: {},
      webRoot: false,
      config: { daemon: { home: daemonHome, local_direct_url: server.directUrl! } },
    });
    try {
      const result = await app.daemons.pairLocal();
      expect(result.daemon.name).toBe("this-machine");
      expect(server.peers()).toHaveLength(1);
      await expect(
        createConsole({ home: false, env: {}, config: { daemon: { home: scratch(".vpd-none-") } } }).then((a) =>
          a.daemons.pairLocal().finally(() => a.close()),
        ),
      ).rejects.toMatchObject({
        code: "console.not_found",
      });
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
    }
  });
});

describe("VIEWPORT_HOME", () => {
  it("finds the local daemon's socket and token under VIEWPORT_HOME", async () => {
    const daemonHome = scratch(".vpd-env-");
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, {
      home: daemonHome,
      direct: { host: "127.0.0.1", port: 0 },
      name: "env-home",
    });
    const app = await createConsole({
      home: false,
      identityVault: memoryVault(),
      env: { VIEWPORT_HOME: daemonHome },
      webRoot: false,
      config: { daemon: { local_direct_url: server.directUrl! } },
    });
    try {
      expect((await app.daemons.pairLocal()).daemon.name).toBe("env-home");
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
    }
  });
});

describe("serve's sign-in line", () => {
  it("opens the browser for a person at a terminal and then does not print the used link", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-serve-open-"));
    let stop: () => void = () => {};
    const opened: string[] = [];
    const lines: string[] = [];
    const running = runCli(["--home", home, "serve", "--no-pair", "--no-sources"], {
      out: (l) => lines.push(l),
      err: () => {},
      env: {},
      cwd: os.homedir(),
      interactive: true,
      open: (url) => opened.push(url),
      consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault(), port: 0 },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    try {
      await until(() => lines.some((l) => l.startsWith("Sign in:")) || undefined);
      expect(opened).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("#t=");
      expect(lines).toContain(
        "Sign in: opened in your browser (single use). `viewport-console open --no-open` prints another link.",
      );
    } finally {
      stop();
      await running;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
