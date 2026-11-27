import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestSupervisor, exit, fakeRunner } from "@viewportai/daemon/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConsole } from "../src/console.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { DaemonRegistry } from "../src/daemons/registry.js";
import { Database } from "../src/store/db.js";
import { keychainVault, memoryVault } from "../src/store/identity.js";
import { secretBox } from "../src/store/secrets.js";
import { createTestConsole, TEST_CONSOLE_URL } from "../src/testing/index.js";

const made: string[] = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), ".vpc-wire-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.doUnmock("@napi-rs/keyring");
});

describe("createConsole wiring", () => {
  it("uses a home: lock, 0600 database, config provisioning, persisted pairings across a restart", async () => {
    const home = scratch();
    fs.writeFileSync(path.join(home, "console.yaml"), 'users: { "dana@example.com": controller }\n');
    const network = inProcessNetwork();
    const daemon = inProcessDaemon(createTestSupervisor({ runners: [fakeRunner("chat", [exit(0)])] }));
    await network.add(daemon);
    const vault = memoryVault();
    const options = {
      home,
      network,
      identityVault: vault,
      env: {},
      webRoot: false as const,
      encryptionKey: "a".repeat(64),
    };
    const first = await createConsole(options);
    await expect(createConsole(options)).rejects.toMatchObject({ code: "console.home_locked" });
    expect(fs.statSync(path.join(home, "console.db")).mode & 0o777).toBe(0o600);
    expect(first.services.auth.user("dana@example.com")?.role).toBe("controller");
    const paired = await first.daemons.pair((await daemon.offer({ targets: ["direct", "relay"] })).link);
    expect(first.daemons.list()).toHaveLength(1);
    expect(await first.services.registry.relayToken(paired.daemon.daemon_id)).toBeUndefined();
    await first.close();
    await first.close();
    const second = await createConsole(options);
    try {
      expect(second.identity.peerId).toBe(first.identity.peerId);
      expect(second.services.hub.isOnline(paired.daemon.daemon_id)).toBe(true);
      expect(second.url).toBe("http://127.0.0.1:7071");
    } finally {
      await second.close();
      await daemon.close();
    }
  });

  it("refuses unsafe homes and bad proxy config, and binds loopback only in local mode", async () => {
    await expect(createConsole({ home: path.join(os.tmpdir(), "vpc-x"), env: {} })).rejects.toMatchObject({
      code: "console.home_invalid",
    });
    await expect(createConsole({ home: false, env: {}, auth: "header" })).rejects.toMatchObject({
      code: "console.config_invalid",
    });
    await expect(createConsole({ home: false, env: {}, auth: "cloudflare-access" })).rejects.toMatchObject({
      code: "console.config_invalid",
    });
    const tailscale = await createConsole({
      home: false,
      env: {},
      auth: "tailscale",
      identityVault: memoryVault(),
      webRoot: false,
    });
    await tailscale.close();
    await using tc = await createTestConsole();
    await expect(tc.app.listen({ host: "0.0.0.0", port: 0 })).rejects.toMatchObject({ code: "console.config_invalid" });
    const listening = await tc.app.listen({ host: "127.0.0.1", port: 0 });
    expect(await tc.app.listen()).toBe(listening);
    expect(tc.app.url).toBe(listening.url);
    const health = await fetch(`${listening.url}/health`);
    expect(await health.json()).toEqual({ ok: true });
  });

  it("serves the built web UI with an SPA fallback and no dotfiles", async () => {
    const webRoot = scratch();
    fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><title>Console</title>");
    fs.mkdirSync(path.join(webRoot, "assets"));
    fs.writeFileSync(path.join(webRoot, "assets", "app.js"), "export {}");
    fs.writeFileSync(path.join(webRoot, ".env"), "SECRET=1");
    await using tc = await createTestConsole({ webRoot });
    const index = await tc.fetch("/inbox/abc");
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await tc.fetch("/assets/app.js")).headers.get("content-type")).toContain("text/javascript");
    const dotfile = await tc.fetch("/.env");
    expect(dotfile.status).toBe(404);
    expect(await dotfile.text()).not.toContain("SECRET");
    expect((await tc.fetch("/hooks/nope")).status).toBe(404);
    expect(TEST_CONSOLE_URL).toBe("http://console.test");
  });
});

describe("daemon registry", () => {
  it("seals relay tokens, keeps pending pairings, and backs the client's PairedDaemonStore", async () => {
    const db = Database.open(":memory:");
    const registry = new DaemonRegistry(db, await secretBox("b".repeat(64)), () => "2026-01-01T00:00:00.000Z");
    await registry.upsert({
      daemon_id: "vpd_a",
      public_key_b64: "k",
      peer_id: "vpp_me",
      role: "controller",
      relay_url: "wss://relay.example",
      relay_token: "tok-0123456789abcdef",
      direct_url: "ws://10.0.0.2:7070/v1/connect",
    });
    expect(db.get<{ relay_token: string }>("SELECT relay_token FROM daemons")?.relay_token).toMatch(/^v1\./);
    expect(await registry.target("vpd_a")).toMatchObject({
      relayToken: "tok-0123456789abcdef",
      relayUrl: "wss://relay.example",
    });
    expect(await registry.target("vpd_missing")).toBeUndefined();
    expect(registry.update("vpd_missing", { label: "x" })).toBeUndefined();
    registry.addPending("vpd_a", "k", { direct: "ws://x" });
    expect(registry.pending()).toHaveLength(1);
    registry.removePending("vpd_a");
    const store = registry.pairedDaemonStore(() => "vpp_me");
    expect(await store.get("vpd_a")).toMatchObject({
      relay_token: "tok-0123456789abcdef",
      direct_url: "ws://10.0.0.2:7070/v1/connect",
    });
    expect(await store.get("vpd_missing")).toBeUndefined();
    await store.set({ daemon_id: "vpd_b", public_key_b64: "k2", role: "viewer", name: "b" });
    expect((await store.list()).map((d) => d.daemon_id)).toEqual(["vpd_a", "vpd_b"]);
    await store.delete("vpd_b");
    expect(registry.get("vpd_b")).toBeUndefined();
  });

  it("resumes an ambiguous pairing on start: keeps it when the daemon answers, drops it when it does not", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [] }));
    const { registry, pairing, hub } = tc.app.services;
    registry.addPending(daemon.daemon_id, "k", {});
    registry.addPending("vpd_gone", "k", {});
    await pairing.resumePending();
    expect(registry.get(daemon.daemon_id)).toBeDefined();
    expect(registry.pending()).toEqual([]);
    daemon.faults.offline(true);
    await hub.remove(daemon.daemon_id);
    registry.addPending(daemon.daemon_id, "k", {});
    await pairing.resumePending();
    expect(registry.get(daemon.daemon_id)).toBeUndefined();
    // An offline daemon is removed here and the operator gets the revoke command.
    const other = await tc.pairDaemon(createTestSupervisor({ runners: [] }));
    other.faults.offline(true);
    await hub.remove(other.daemon_id);
    const result = await pairing.unpair(other.daemon_id);
    expect(result).toMatchObject({ left: false, command: expect.stringMatching(/^viewport-daemon peers revoke vpp_/) });
  });
});

describe("identity in the OS keychain", () => {
  it("stores the identity record through @napi-rs/keyring when available", async () => {
    const secrets = new Map<string, string>();
    vi.doMock("@napi-rs/keyring", () => ({
      AsyncEntry: class {
        constructor(
          readonly service: string,
          readonly account: string,
        ) {}
        async getPassword() {
          return secrets.get(`${this.service}/${this.account}`) ?? null;
        }
        async setPassword(p: string) {
          secrets.set(`${this.service}/${this.account}`, p);
        }
      },
    }));
    const vault = (await keychainVault("/tmp/home-a"))!;
    expect(vault.kind).toBe("keychain");
    expect(await vault.load()).toBeUndefined();
    await vault.create({ v: 1, public_key_b64: "a", private_key_b64: "b" });
    await vault.create({ v: 1, public_key_b64: "c", private_key_b64: "d" });
    expect((await vault.load())?.public_key_b64).toBe("a");
    await vault.replace({ v: 1, public_key_b64: "e", private_key_b64: "f" });
    expect((await vault.load())?.public_key_b64).toBe("e");
    vi.doMock("@napi-rs/keyring", () => {
      throw new Error("no keychain");
    });
    expect(await keychainVault("/tmp/home-b")).toBeUndefined();
  });
});
