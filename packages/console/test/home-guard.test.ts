import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@viewportai/daemon/server";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/main.js";
import { ConsoleClient } from "../src/client/index.js";
import { createConsole } from "../src/console.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { HomeGuard, insideRoot, isolationRoots } from "../src/store/home-guard.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole, until } from "../src/testing/index.js";

/**
 * DESIGN 11 row 1: a daemon that isolates its children hides only ~/.viewport/console and $VIEWPORT_CONSOLE_HOME. A
 * Console home elsewhere is readable by agents, CLI token included, so Console refuses to pair the local daemon and
 * the CLI token's sign-in links leave out approve.
 */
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

async function localDaemon(childIsolation: "home" | "none" = "home") {
  const network = inProcessNetwork();
  const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), { name: "here", childIsolation });
  await network.add(daemon);
  network.setLocal(daemon);
  return { network, daemon };
}

describe("HomeGuard", () => {
  it("covers the default home and $VIEWPORT_CONSOLE_HOME, not another --home", () => {
    const home = scratch(".vpc-guard-");
    const fakeHome = scratch(".vpc-user-");
    const def = path.join(fakeHome, ".viewport", "console");
    expect(new HomeGuard(null, {}).coverage()).toBe("memory");
    expect(new HomeGuard(def, {}, fakeHome).coverage()).toBe("default");
    expect(new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: home }, fakeHome).coverage()).toBe("env");
    expect(new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: `${home}/` }, fakeHome).coverage()).toBe("env");
    expect(new HomeGuard(home, {}, fakeHome).coverage()).toBe("unprotected");
    expect(new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: def }, fakeHome).covered()).toBe(false);
    // A symlink to the home names the same directory.
    const link = path.join(fakeHome, "link");
    fs.symlinkSync(home, link);
    expect(new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: link }, fakeHome).coverage()).toBe("env");
  });

  it("counts only the default home as hidden from every daemon on the machine", () => {
    const home = scratch(".vpc-guard-");
    const fakeHome = scratch(".vpc-user-");
    const def = path.join(fakeHome, ".viewport", "console");
    expect(new HomeGuard(null, {}).hiddenFromEveryDaemon()).toBe(true);
    expect(new HomeGuard(def, {}, fakeHome).hiddenFromEveryDaemon()).toBe(true);
    expect(new HomeGuard(def, {}, fakeHome).warning()).toBeUndefined();
    // $VIEWPORT_CONSOLE_HOME: a daemon started without the same export does not hide it.
    const env = new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: home }, fakeHome);
    expect(env.covered()).toBe(true);
    expect(env.hiddenFromEveryDaemon()).toBe(false);
    expect(env.warning()).toMatch(/^Unverified: .*daemon started without it .*can only read here/);
    // Verified by this machine's daemon: still not by the others.
    const verified = new HomeGuard(home, {}, fakeHome);
    verified.check({ isolation: [home] });
    expect(verified.coverage()).toBe("daemon");
    expect(verified.hiddenFromEveryDaemon()).toBe(false);
    expect(verified.warning()).toMatch(/Other daemons on this machine hide only ~\/\.viewport\/console/);
    // The default home stays the default when the daemon lists it.
    const both = new HomeGuard(def, {}, fakeHome);
    both.check({ isolation: [path.join(fakeHome, ".viewport")] });
    expect(both.coverage()).toBe("default");
    expect(both.hiddenFromEveryDaemon()).toBe(true);
    // The daemon's word that it does not hide it wins.
    const not = new HomeGuard(def, {}, fakeHome);
    not.check({ isolation: ["/nowhere"] });
    expect(not.coverage()).toBe("unprotected");
    expect(not.hiddenFromEveryDaemon()).toBe(false);
  });

  it("lets a daemon's listed deny roots decide when it lists them (hello.isolation)", () => {
    const home = scratch(".vpc-guard-");
    expect(isolationRoots({})).toBeUndefined();
    expect(isolationRoots({ isolation: ["relative/path"] })).toBeUndefined();
    expect(isolationRoots({ isolation: { roots: [home] } })).toBeUndefined();
    expect(isolationRoots({ isolation: [home] })).toEqual([home]);
    expect(insideRoot(path.join(home, "x"), home)).toBe(true);
    expect(insideRoot(`${home}-sibling`, home)).toBe(false);
    const covered = new HomeGuard(home, {});
    expect(covered.check({ isolation: [path.dirname(home)] })).toEqual({ coverage: "daemon", verified: true });
    const env = new HomeGuard(home, { VIEWPORT_CONSOLE_HOME: home });
    // The daemon's word beats the interim rule: it did not get $VIEWPORT_CONSOLE_HOME after all.
    expect(env.check({ isolation: ["/nowhere"] })).toEqual({ coverage: "unprotected", verified: true });
    expect(env.covered()).toBe(false);
  });
});

describe("pairing the local daemon from an unprotected home", () => {
  it("refuses, with the export line; pairs with the override and warns; pairs when $VIEWPORT_CONSOLE_HOME names it", async () => {
    const home = scratch(".vpc-try-");
    const { network, daemon } = await localDaemon();
    const open = (env: Record<string, string>) =>
      createConsole({ home, env, network, identityVault: memoryVault(), webRoot: false });
    let app = await open({});
    try {
      const refused = await app.daemons.pairLocal().catch((e: unknown) => e);
      expect(refused).toMatchObject({
        code: "console.home_unprotected",
        details: { home, fix: `export VIEWPORT_CONSOLE_HOME=${home}`, verified: false },
      });
      expect(String((refused as Error).message)).toMatch(
        /hides only ~\/\.viewport\/console and \$VIEWPORT_CONSOLE_HOME/,
      );
      expect(app.daemons.list()).toEqual([]);
      // On start (keep) as well.
      await expect(app.daemons.pairLocal({ keep: true })).rejects.toMatchObject({ code: "console.home_unprotected" });
      const forced = await app.daemons.pairLocal({ allowUnprotectedHome: true });
      expect(forced.warnings.join(" ")).toMatch(/Paired anyway \(--unprotected-home\)/);
      // Over the API too: refused unless the request says unprotected_home.
      const t = (await app.services.auth.createToken("adm", ["read", "admin"], { createdBy: "t" })).token;
      const client = new ConsoleClient({
        url: "http://127.0.0.1:7071",
        token: t,
        fetch: ((i: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(i, init))) as typeof fetch,
      });
      await expect(client.daemons.pairLocal()).rejects.toMatchObject({ code: "console.home_unprotected", status: 409 });
      expect((await client.daemons.pairLocal({ unprotectedHome: true })).warnings.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
    app = await open({ VIEWPORT_CONSOLE_HOME: home });
    try {
      const paired = await app.daemons.pairLocal({ keep: true });
      // The in-process daemon lists no deny roots (an older daemon): Console says what it assumes.
      expect(paired.warnings.join(" ")).toMatch(/assumes the daemon was started with the same VIEWPORT_CONSOLE_HOME/);
    } finally {
      await app.close();
      await daemon.close();
    }
  });

  it("does not apply to a daemon without child isolation (it hides nothing; that has its own warning)", async () => {
    const home = scratch(".vpc-try-");
    const { network, daemon } = await localDaemon("none");
    const app = await createConsole({ home, env: {}, network, identityVault: memoryVault(), webRoot: false });
    try {
      const paired = await app.daemons.pairLocal();
      expect(paired.warnings.join(" ")).toMatch(/no child isolation/);
    } finally {
      await app.close();
      await daemon.close();
    }
  });
});

describe("a daemon that lists its deny roots (daemon 9f3f427: console_home, hello.isolation)", () => {
  /** A real daemon with a stubbed working sandbox backend, so `child_isolation: "home"` on every platform. */
  async function realDaemon() {
    const daemonHome = fs.realpathSync(scratch(".vpd-guard-"));
    const supervisor = createTestSupervisor({
      runners: [],
      home: daemonHome,
      sandbox: { probe: () => ({ ok: true }), install: [] },
    } as never);
    const server = await serve(supervisor, { home: daemonHome, direct: { host: "127.0.0.1", port: 0 }, name: "real" });
    return { daemonHome, supervisor, server };
  }
  const vault = memoryVault();
  const consoleOn = (home: string, daemonHome: string, directUrl: string) =>
    createConsole({
      home,
      env: {},
      identityVault: vault,
      webRoot: false,
      config: { daemon: { home: daemonHome, local_direct_url: directUrl } },
    });

  it("sends Console's home in the offer, so the daemon hides it and the pair succeeds from a bare --home", async () => {
    const { daemonHome, supervisor, server } = await realDaemon();
    const home = fs.realpathSync(scratch(".vpc-try-"));
    let app = await consoleOn(home, daemonHome, server.directUrl!);
    try {
      expect(app.services.homeGuard.coverage()).toBe("unprotected");
      const paired = await app.daemons.pairLocal();
      expect(paired.warnings.join(" ")).not.toMatch(/VIEWPORT_CONSOLE_HOME/);
      expect(supervisor.sandbox.denied).toContain(home);
      expect(app.services.homeGuard.coverage()).toBe("daemon");
      // Hidden from this daemon now, not from a daemon started elsewhere: the CLI token's links stay capped.
      const { LOCAL_CLI_CREATOR } = await import("../src/auth/auth.js");
      const cli = (
        await app.services.auth.createToken("cli", ["read", "control", "admin"], { createdBy: LOCAL_CLI_CREATOR })
      ).token;
      const minted = await app.fetch(
        new Request("http://127.0.0.1:7071/api/v1/login/links", {
          method: "POST",
          headers: { authorization: `Bearer ${cli}` },
        }),
      );
      const body = (await minted.json()) as { scopes?: string[]; warning?: string };
      expect(body.scopes).toEqual(["read"]);
      expect(body.warning).toMatch(/verified that it hides Console's home .*Other daemons on this machine/);
    } finally {
      await app.close();
    }
    // Next start: the daemon remembers the home, so the working pairing is kept.
    app = await consoleOn(home, daemonHome, server.directUrl!);
    try {
      const kept = await app.daemons.pairLocal({ keep: true });
      expect(kept.kept).toBe(true);
      expect(app.services.homeGuard.coverage()).toBe("daemon");
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
    }
  });

  it("an older daemon (no hello.isolation) gets the interim rule: refused bare, a warning with $VIEWPORT_CONSOLE_HOME", async () => {
    const { daemonHome, supervisor, server } = await realDaemon();
    const home = fs.realpathSync(scratch(".vpc-try-"));
    const older = async (env: Record<string, string>) => {
      const app = await createConsole({
        home,
        env,
        identityVault: memoryVault(),
        webRoot: false,
        config: { daemon: { home: daemonHome, local_direct_url: server.directUrl! } },
      });
      const network = app.services.hub.network as { local?: () => Promise<unknown> };
      const original = network.local!.bind(network);
      network.local = async () => {
        const access = (await original()) as { hello(): Promise<Record<string, unknown>> } | undefined;
        if (!access) return access;
        const hello = access.hello.bind(access);
        return Object.assign(access, {
          hello: async () => {
            const { isolation: _, ...rest } = await hello();
            return rest;
          },
        });
      };
      return app;
    };
    let app = await older({});
    try {
      await expect(app.daemons.pairLocal()).rejects.toMatchObject({
        code: "console.home_unprotected",
        details: { verified: false },
      });
      expect(supervisor.sandbox.denied).not.toContain(home);
    } finally {
      await app.close();
    }
    app = await older({ VIEWPORT_CONSOLE_HOME: home });
    try {
      const paired = await app.daemons.pairLocal();
      expect(paired.warnings.join(" ")).toMatch(/hello has no isolation list/);
      // The offer still carried console_home, so the hub's own connection (not simulated) may verify it at once.
      expect(["env", "daemon"]).toContain(app.services.homeGuard.coverage());
    } finally {
      await app.close();
      await server.close();
      await supervisor.close();
    }
  });
});

describe("every reconnect of this machine's daemon checks hello.isolation", () => {
  it("marks the home unprotected when a reconnect drops it, without disconnecting", async () => {
    const home = fs.realpathSync(scratch(".vpc-try-"));
    const network = inProcessNetwork();
    // The options object stays the daemon's: changing `isolation` changes what its next hello lists.
    const opts: { name: string; isolation?: string[] } = { name: "here", isolation: [home] };
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [] }), opts);
    await network.add(daemon);
    network.setLocal(daemon);
    const app = await createConsole({
      home,
      env: { VIEWPORT_CONSOLE_HOME: home },
      network,
      identityVault: memoryVault(),
      webRoot: false,
    });
    const changes: string[] = [];
    try {
      const paired = await app.daemons.pairLocal();
      const id = paired.daemon.daemon_id;
      expect(app.services.homeGuard.coverage()).toBe("daemon");
      app.services.homeGuard.onChange((c) => changes.push(c));
      const { LOCAL_CLI_CREATOR } = await import("../src/auth/auth.js");
      const cli = (
        await app.services.auth.createToken("cli", ["read", "control", "admin"], { createdBy: LOCAL_CLI_CREATOR })
      ).token;
      const call = (pathname: string, init: RequestInit = {}) =>
        app.fetch(
          new Request(`http://127.0.0.1:7071${pathname}`, {
            ...init,
            headers: { authorization: `Bearer ${cli}`, ...(init.headers ?? {}) },
          }),
        );
      const link = async () =>
        (await (await call("/api/v1/login/links", { method: "POST" })).json()) as {
          scopes?: string[];
          warning?: string;
        };
      // Verified by this daemon only: capped all along, and the warning says which case it is.
      expect(await link()).toMatchObject({ scopes: ["read"], warning: expect.stringMatching(/verified/) });
      // The daemon restarts: its channels drop and Console connects again.
      const bounce = async () => {
        daemon.faults.drop();
        await until(() => (app.services.hub.isOnline(id) ? undefined : true));
        await app.services.hub.reconnect(id);
        await until(() => (app.services.hub.isOnline(id) ? true : undefined));
      };

      // The daemon restarts without the home in its deny roots.
      opts.isolation = [path.join(os.homedir(), ".viewport", "console")];
      await bounce();
      await until(() => (app.services.homeGuard.coverage() === "unprotected" ? true : undefined));
      expect(changes).toEqual(["unprotected"]);
      expect(app.services.hub.isOnline(id)).toBe(true);
      expect(await link()).toMatchObject({
        scopes: ["read"],
        warning: expect.stringMatching(/not in the daemon's read-deny roots/),
      });
      const admin = (await app.services.auth.createToken("adm", ["read", "admin"], { createdBy: "t" })).token;
      const doctor = (await (
        await app.fetch(
          new Request("http://127.0.0.1:7071/api/v1/doctor", { headers: { authorization: `Bearer ${admin}` } }),
        )
      ).json()) as { warnings: string[]; home_coverage: string };
      expect(doctor.home_coverage).toBe("unprotected");
      expect(doctor.warnings.join(" ")).toMatch(/not in the daemon's read-deny roots/);

      // A reconnect that lists nothing (an older daemon) keeps the last word: still unprotected.
      opts.isolation = undefined;
      await bounce();
      expect(app.services.hub.isOnline(id)).toBe(true);
      expect(app.services.homeGuard.coverage()).toBe("unprotected");

      // Listed again: covered again.
      opts.isolation = [home];
      await bounce();
      await until(() => (app.services.homeGuard.coverage() === "daemon" ? true : undefined));
      expect(changes).toEqual(["unprotected", "daemon"]);
    } finally {
      await app.close();
      await daemon.close();
    }
  });
});

describe("sign-in links from the CLI token in an unprotected home", () => {
  async function linkFor(envFor: (home: string) => Record<string, string>) {
    const home = scratch(".vpc-try-");
    const env = envFor(home);
    const app = await createConsole({
      home,
      env,
      identityVault: memoryVault(),
      webRoot: false,
      network: inProcessNetwork(),
    });
    const call = (pathname: string, init: RequestInit = {}) =>
      app.fetch(new Request(`http://127.0.0.1:7071${pathname}`, init));
    // What `viewport-console open` holds: the local CLI's token (never approve).
    const { LOCAL_CLI_CREATOR } = await import("../src/auth/auth.js");
    const cli = (
      await app.services.auth.createToken("cli", ["read", "control", "admin"], { createdBy: LOCAL_CLI_CREATOR })
    ).token;
    const minted = await call("/api/v1/login/links", { method: "POST", headers: { authorization: `Bearer ${cli}` } });
    const body = (await minted.json()) as { url: string; scopes?: string[]; warning?: string };
    const signIn = await call("/api/v1/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:7071" },
      body: JSON.stringify({ token: new URL(body.url).hash.slice("#t=".length) }),
    });
    const { session } = (await signIn.json()) as { session: string };
    const me = (await (await call("/api/v1/me", { headers: { authorization: `Bearer ${session}` } })).json()) as {
      scopes: string[];
    };
    return { app, call, body, session, me, home };
  }

  it("gives read only, says why, and lets an approve-holding session mint a full link", async () => {
    const { app, call, body, session, me, home } = await linkFor(() => ({}));
    try {
      expect(body.scopes).toEqual(["read"]);
      expect(body.warning).toContain(`export VIEWPORT_CONSOLE_HOME=${home}`);
      expect(me.scopes).toEqual(["read"]);
      // No admin: it cannot mint a token with approve, nor another link.
      const token = await call("/api/v1/tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "x", scopes: ["approve"] }),
      });
      expect(token.status).toBe(403);
      const again = await call("/api/v1/login/links", {
        method: "POST",
        headers: { authorization: `Bearer ${session}` },
      });
      expect(again.status).toBe(403);
      // A session that holds approve (signed in through `serve`'s own link) still mints full links.
      const full = await app.services.auth.createSession((await app.services.auth.user("local"))!.id);
      const fullLink = (await (
        await call("/api/v1/login/links", { method: "POST", headers: { authorization: `Bearer ${full}` } })
      ).json()) as { scopes?: string[] };
      expect(fullLink.scopes).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("stays capped when $VIEWPORT_CONSOLE_HOME names the home: a daemon started without it reads the token", async () => {
    const { app, call, body, me } = await linkFor((home) => ({ VIEWPORT_CONSOLE_HOME: home }));
    try {
      expect(body.scopes).toEqual(["read"]);
      expect(body.warning).toMatch(/^Unverified: .*\$VIEWPORT_CONSOLE_HOME.*session `serve` opened/);
      expect(me.scopes).toEqual(["read"]);
      // The link `serve` prints to its terminal (never on disk) still signs in with every permission.
      const signIn = await call("/api/v1/login", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:7071" },
        body: JSON.stringify({ token: new URL(await app.signInLink()).hash.slice("#t=".length) }),
      });
      const { session } = (await signIn.json()) as { session: string };
      const full = (await (await call("/api/v1/me", { headers: { authorization: `Bearer ${session}` } })).json()) as {
        role: string;
        scopes: string[];
      };
      expect(full.role).toBe("admin");
      expect(full.scopes).toContain("approve");
      const doctor = (await (
        await call("/api/v1/doctor", { headers: { authorization: `Bearer ${session}` } })
      ).json()) as { home_coverage: string; cli_token: string; warnings: string[] };
      expect(doctor).toMatchObject({ home_coverage: "env", cli_token: "read" });
      expect(doctor.warnings.join(" ")).toMatch(/^Unverified/);
    } finally {
      await app.close();
    }
  });

  it("gives a full session where nothing is on disk (an in-memory Console)", async () => {
    const app = await createConsole({ home: false, env: {}, identityVault: memoryVault(), webRoot: false });
    try {
      const { LOCAL_CLI_CREATOR } = await import("../src/auth/auth.js");
      const cli = (
        await app.services.auth.createToken("cli", ["read", "control", "admin"], { createdBy: LOCAL_CLI_CREATOR })
      ).token;
      const minted = await app.fetch(
        new Request("http://127.0.0.1:7071/api/v1/login/links", {
          method: "POST",
          headers: { authorization: `Bearer ${cli}` },
        }),
      );
      expect(((await minted.json()) as { scopes?: string[] }).scopes).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe("the CLI in an unprotected home", () => {
  it("serve warns and does not pair; open warns on stderr", async () => {
    const home = scratch(".vpc-try-");
    const { network, daemon } = await localDaemon();
    let stop: () => void = () => {};
    const out = io({
      consoleOptions: { network, identityVault: memoryVault(), port: 0, webRoot: false },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    const running = runCli(["--home", home, "--no-sources", "--no-open"], out);
    await until(() => out.lines.some((l) => l.startsWith("Sign in:")) || undefined);
    expect(out.errors.join("\n")).toContain(`export VIEWPORT_CONSOLE_HOME=${home}`);
    expect(out.errors.join("\n")).toContain("Did not pair this machine's daemon");
    expect(out.lines.some((l) => l.startsWith("Paired"))).toBe(false);
    const opened = io();
    expect(await runCli(["--home", home, "open"], opened)).toBe(0);
    expect(opened.lines[0]).toMatch(/\/login#t=/);
    expect(opened.errors.join(" ")).toMatch(/can only read here/);
    stop();
    expect(await running).toBe(0);
    await daemon.close();
  });
});

describe("the CLI with $VIEWPORT_CONSOLE_HOME (the quickstart's export)", () => {
  it("serve says the home is unverified and prints a full sign-in link; open is capped; doctor says both", async () => {
    const home = scratch(".vpc-try-");
    const env = { VIEWPORT_CONSOLE_HOME: home };
    let stop: () => void = () => {};
    const out = io({
      env,
      consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault(), port: 0, webRoot: false },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    const running = runCli(["--no-pair", "--no-open"], out);
    await until(() => out.lines.some((l) => l.startsWith("Sign in:")) || undefined);
    expect(out.errors.join("\n")).toMatch(/warning: Unverified: .*daemon started without it/);
    const link = out.lines
      .find((l) => l.startsWith("Sign in:"))!
      .split(" ")
      .pop()!;
    const base = new URL(link).origin;
    const login = await fetch(`${base}/api/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ token: new URL(link).hash.slice("#t=".length) }),
    });
    const { session } = (await login.json()) as { session: string };
    const me = (await (
      await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${session}` } })
    ).json()) as {
      scopes: string[];
    };
    expect(me.scopes).toEqual(expect.arrayContaining(["read", "control", "approve", "admin"]));
    const opened = io({ env });
    expect(await runCli(["open"], opened)).toBe(0);
    expect(opened.errors.join(" ")).toMatch(/^warning: Unverified: .*can only read here/);
    const doctor = io({ env });
    expect(await runCli(["doctor"], doctor)).toBe(0);
    expect(doctor.lines).toContain(
      "home coverage     unverified ($VIEWPORT_CONSOLE_HOME; daemons started without the export do not hide it)",
    );
    expect(doctor.lines).toContain("cli token         read only (and the links it mints)");
    stop();
    expect(await running).toBe(0);
  });
});

describe("the CLI token itself in a home not every daemon hides", () => {
  it("can only read: the token, relabel and sign-out calls an agent made with it are refused, and say why", async () => {
    const home = scratch(".vpc-try-");
    const { network, daemon } = await localDaemon();
    const app = await createConsole({
      home,
      env: { VIEWPORT_CONSOLE_HOME: home },
      network,
      identityVault: memoryVault(),
      webRoot: false,
    });
    try {
      const paired = await app.daemons.pairLocal();
      const { LOCAL_CLI_CREATOR } = await import("../src/auth/auth.js");
      const cli = (
        await app.services.auth.createToken("cli", ["read", "control", "admin"], { createdBy: LOCAL_CLI_CREATOR })
      ).token;
      const approver = (await app.services.auth.exchange(new URL(await app.signInLink()).hash.slice("#t=".length)))
        .session;
      const call = (pathname: string, init: RequestInit = {}, env?: unknown) =>
        app.fetch(
          new Request(`http://127.0.0.1:7071${pathname}`, {
            ...init,
            headers: { authorization: `Bearer ${cli}`, "content-type": "application/json", ...(init.headers ?? {}) },
          }),
          env,
        );
      const me = (await (await call("/api/v1/me")).json()) as { role: string; scopes: string[] };
      expect(me).toMatchObject({ role: "viewer", scopes: ["read"] });
      // 1. A lasting token, 2. relabeling a daemon, 3. signing the approver out.
      const attempts = [
        await call("/api/v1/tokens", { method: "POST", body: JSON.stringify({ name: "keep", scopes: ["admin"] }) }),
        await call(`/api/v1/daemons/${paired.daemon.daemon_id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: "build-box" }),
        }),
        await call("/api/v1/auth/revoke-sessions", { method: "POST", body: "{}" }),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(403);
        const error = (await res.json()) as { message: string; details: { reason: string } };
        expect(error.details.reason).toBe("cli_token_capped");
        expect(error.message).toMatch(/The CLI's token can only read in this home/);
      }
      expect(app.services.auth.tokens().map((t) => t.name)).not.toContain("keep");
      expect(app.daemons.list()[0]!.name).not.toBe("build-box");
      expect(
        await app.services.auth.authenticate({
          headers: new Headers({ authorization: `Bearer ${approver}` }),
          remoteAddress: undefined,
        }),
      ).toBeDefined();
      // No control either: no sessions on paired daemons, no pairing.
      const started = await call(`/api/v1/daemons/${paired.daemon.daemon_id}/sessions`, {
        method: "POST",
        body: JSON.stringify({ runner: "command", cwd: "/" }),
      });
      expect(started.status).toBe(403);
      expect((await call("/api/v1/daemons", { method: "POST", body: JSON.stringify({ local: true }) })).status).toBe(
        403,
      );
      // Its links read too, and a session from one cannot do more.
      const link = (await (await call("/api/v1/login/links", { method: "POST" })).json()) as { scopes: string[] };
      expect(link.scopes).toEqual(["read"]);
      // Doctor still answers, so the CLI can say what is wrong.
      expect((await call("/api/v1/doctor")).status).toBe(200);
      // The same token from code in this process (the CLI that opened the home itself, no server running) keeps
      // its scopes: a network request can never set that binding.
      const local = await call(
        "/api/v1/tokens",
        { method: "POST", body: JSON.stringify({ name: "ok", scopes: ["read"] }) },
        { trustedLocal: true },
      );
      expect(local.status).toBe(201);
    } finally {
      await app.close();
      await daemon.close();
    }
  });

  it("the CLI says what to do when the running server refuses a command, and runs it with the server stopped", async () => {
    const home = scratch(".vpc-try-");
    const env = { VIEWPORT_CONSOLE_HOME: home };
    let stop: () => void = () => {};
    const out = io({
      env,
      consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault(), port: 0, webRoot: false },
      untilSignal: () => new Promise<void>((r) => (stop = r)),
    });
    const running = runCli(["--no-pair", "--no-open"], out);
    await until(() => out.lines.some((l) => l.startsWith("Sign in:")) || undefined);
    const refused = io({ env });
    expect(await runCli(["tokens", "add", "x", "--scopes", "read"], refused)).not.toBe(0);
    expect(refused.errors.join(" ")).toMatch(/The CLI's token can only read in this home.*session `serve` opened/);
    stop();
    expect(await running).toBe(0);
    const offline = io({ env, consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault() } });
    expect(await runCli(["tokens", "add", "x", "--scopes", "read"], offline)).toBe(0);
    expect(offline.lines[0]).toMatch(/^vct_/);
  });
});

describe("HITL reply URLs (DESIGN 6.1)", () => {
  it("refuses metadata and link-local always, private ranges without allow_private, and checks names", async () => {
    let target = "127.0.0.1";
    await using tc = await createTestConsole({
      lookup: async (host: string) => (host.endsWith(".test") ? [target] : ["127.0.0.1"]),
    });
    const add = (name: string, reply_url: string, extra: Record<string, unknown> = {}) =>
      tc.app.sources.add({ kind: "hitl", name, reply_url, ...extra });
    await expect(add("meta", "http://169.254.169.254/hitl/console")).rejects.toMatchObject({
      code: "console.invalid_request",
      details: { reason: "reply_url_forbidden" },
    });
    await expect(add("meta6", "http://[fd00:ec2::254]/hitl/console", { allow_private: true })).rejects.toMatchObject({
      details: { reason: "reply_url_forbidden" },
    });
    await expect(add("lan", "http://10.0.0.5/hitl/console")).rejects.toMatchObject({
      details: { reason: "reply_url_private" },
    });
    await expect(add("lan6", "http://[::ffff:192.168.1.4]/hitl/console")).rejects.toMatchObject({
      details: { reason: "reply_url_private" },
    });
    expect((await add("lan-ok", "http://10.0.0.5/hitl/console", { allow_private: true })).source.config).toMatchObject({
      allow_private: true,
    });
    expect((await add("loop", "http://127.0.0.1:3000/hitl/console")).created).toBe(true);
    target = "169.254.169.254";
    await expect(add("named", "http://metadata.test/hitl/console")).rejects.toMatchObject({
      details: { reason: "reply_url_forbidden" },
    });
  });

  it("checks again before each delivery: a name that now resolves to metadata is not sent to", async () => {
    let target: string | undefined;
    const sent: string[] = [];
    await using tc = await createTestConsole({
      lookup: async (host: string) => {
        if (target && host.endsWith(".test")) return [target];
        throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      },
      fetch: (async (input: RequestInfo | URL) => {
        sent.push(String(input));
        return new Response("{}", { status: 500 });
      }) as typeof fetch,
    });
    const admin = await tc.as("ada", "admin");
    const added = await admin.sources.add({
      kind: "hitl",
      name: "refunds",
      reply_url: "http://gate.test/hitl/console",
      protocol: "webhook",
    });
    const body = JSON.stringify({
      type: "approval.requested",
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        approval_id: "apr_1",
        tool: "issue_refund",
        args: { amount: 900 },
        args_digest: `sha256:${"a".repeat(64)}`,
        digest: `sha256:${"b".repeat(64)}`,
        risk: 10,
        rules: ["large"],
        reason: "Refunds need a human",
        requester: "agent-1",
        tenant: "acme",
        expires_at: "2026-01-01T01:00:00.000Z",
        approver: "finance",
        to: null,
        edits: true,
        answers: ["approve", "deny"],
      },
    });
    const { standardWebhookHeaders } = await import("@viewportai/hitl/crypto");
    const hooked = await tc.fetch(`/hooks/hitl/${added.source.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await standardWebhookHeaders(added.webhook!.secret, "m", Math.floor(tc.clock.now() / 1000), body)),
      },
      body,
    });
    expect(hooked.status, await hooked.clone().text()).toBeLessThan(300);
    const item = (await admin.inbox.first())!;
    target = "169.254.169.254";
    await item.approve();
    await tc.advance(1000);
    const final = await admin.inbox.get(item.key);
    expect(final.delivery).toMatchObject({
      state: "failed",
      error: { code: "console.invalid_request", message: expect.stringMatching(/metadata/) },
    });
    expect(sent).toEqual([]);
  });
});

describe("sources add hitl without a running Console", () => {
  it("says the URL uses the configured address", async () => {
    const home = scratch(".vpc-src-");
    const out = io({ consoleOptions: { network: inProcessNetwork(), identityVault: memoryVault() } });
    expect(await runCli(["--home", home, "sources", "add", "hitl", "--name", "g"], out)).toBe(0);
    expect(out.lines.join("\n")).toMatch(/VIEWPORT_HITL_CONSOLE_URL=http:\/\/hsrc_/);
    expect(out.errors.join(" ")).toMatch(/no Console is running on this home.*127\.0\.0\.1:7071.*--port 0/);
  });
});
