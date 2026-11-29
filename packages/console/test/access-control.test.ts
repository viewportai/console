import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { LOCAL_CLI_CREATOR } from "../src/auth/auth.js";
import { ConsoleClient } from "../src/client/index.js";
import { createConsole } from "../src/console.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole, TEST_CONSOLE_URL } from "../src/testing/index.js";

describe("scope escalation", () => {
  it("a principal grants only scopes it holds", async () => {
    await using tc = await createTestConsole();
    const adminNoApprove = await tc.token("ops", ["read", "control", "admin"]);
    await expect(adminNoApprove.tokens.create("bot", ["read", "approve"])).rejects.toMatchObject({
      code: "console.forbidden",
      details: { scopes: ["approve"] },
    });
    expect((await adminNoApprove.tokens.create("reader", ["read"])).token).toMatch(/^vct_reader_/);
    const full = await tc.as("ada", "admin");
    expect((await full.tokens.create("bot", ["read", "approve"])).token).toMatch(/^vct_bot_/);
  });

  it("only a principal holding approve, or the local CLI token, mints sign-in links", async () => {
    await using tc = await createTestConsole();
    const ops = await tc.token("ops", ["read", "control", "admin"]);
    await expect(ops.signInLink()).rejects.toMatchObject({ code: "console.forbidden", details: { needs: "approve" } });
    const { token } = await tc.app.services.auth.createToken("cli", ["read", "control", "admin"], {
      createdBy: LOCAL_CLI_CREATOR,
    });
    const cli = new ConsoleClient({
      url: TEST_CONSOLE_URL,
      token,
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => tc.fetch(new Request(i, init))) as typeof fetch,
    });
    expect(await cli.signInLink()).toMatch(/\/login#t=/);
    // A token named cli created through the API is not the local CLI token.
    const fake = await tc.token("cli2", ["read", "admin"]);
    await expect(fake.signInLink()).rejects.toMatchObject({ code: "console.forbidden" });
  });
});

describe("tenant-scoped administration", () => {
  it("a tenant-scoped admin cannot use Console-wide admin routes, including widening itself", async () => {
    await using tc = await createTestConsole();
    const scoped = await tc.as("acme-admin", "admin", { tenants: ["acme"] });
    for (const call of [
      () => scoped.users.set("acme-admin", "admin"),
      () => scoped.users.list(),
      () => scoped.tokens.list(),
      () => scoped.tokens.create("x", ["read"], ["acme"]),
      () => scoped.sources.add({ kind: "hitl", name: "x" }),
      () => scoped.doctor(),
      () => scoped.identity(),
      () => scoped.signInLink(),
      () => scoped.daemons.preview("x"),
    ])
      await expect(call()).rejects.toMatchObject({ code: "console.forbidden" });
    expect((await scoped.me()).tenants).toEqual(["acme"]);
  });
});

describe("the read scope", () => {
  it("a token without read can only ask who it is, and cannot open a live socket", async () => {
    await using tc = await createTestConsole();
    const approveOnly = await tc.token("approver", ["approve"]);
    expect((await approveOnly.me()).scopes).toEqual(["approve"]);
    await expect(approveOnly.inbox.list()).rejects.toMatchObject({
      code: "console.forbidden",
      details: { needs: "read" },
    });
    await expect(approveOnly.request("POST", "/api/v1/live/ticket")).rejects.toMatchObject({
      code: "console.forbidden",
    });
    const principal = (await tc.app.services.auth.authenticate({
      headers: new Headers({
        authorization: `Bearer ${(await tc.app.services.auth.createToken("w", ["approve"], { createdBy: "t" })).token}`,
      }),
      remoteAddress: undefined,
    }))!;
    const ticket = tc.app.services.auth.issueTicket(principal);
    expect(tc.app.services.auth.redeemTicket(ticket)).toBeUndefined();
  });
});

describe("a failed re-pair never destroys a working pairing", () => {
  it("keeps the record and the live connection when a re-pair is rejected or ambiguous", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [] }));
    const id = daemon.daemon_id;
    const before = tc.app.services.registry.get(id)!;
    // A relay forges a reject during the re-pair.
    daemon.faults.reject({ code: "daemon.pair_offer_invalid", message: "forged" });
    await expect(tc.app.daemons.pair((await daemon.offer()).link, { replace: true })).rejects.toMatchObject({
      code: "console.pair_link_used",
    });
    expect(tc.app.services.registry.get(id)).toEqual(before);
    expect(tc.app.services.hub.isOnline(id)).toBe(true);
    // An operator refusal (`--confirm` says no) is just as harmless.
    const offer = await daemon.offer();
    const used = await tc.app.daemons.pair(offer.link, { replace: true });
    expect(used.daemon.daemon_id).toBe(id);
    await expect(tc.app.daemons.pair(offer.link, { replace: true })).rejects.toMatchObject({
      code: "console.pair_link_used",
    });
    expect(tc.app.services.registry.get(id)).toBeDefined();
    expect(tc.app.services.registry.pending()).toEqual([]);
    expect(tc.app.services.hub.isOnline(id)).toBe(true);
  });
});

describe("user removal, session lifetime, live re-checks", () => {
  it("removes users and their sessions, revokes sessions, and ends sessions after 30 days", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const dana = await tc.as("dana", "controller");
    expect((await dana.me()).id).toBe("dana");
    await admin.request("DELETE", "/api/v1/users/dana");
    await expect(dana.me()).rejects.toMatchObject({ code: "console.unauthorized" });
    await expect(admin.request("DELETE", "/api/v1/users/dana")).rejects.toMatchObject({ code: "console.not_found" });
    await expect(admin.request("DELETE", "/api/v1/users/local")).rejects.toMatchObject({ code: "console.forbidden" });
    const sam = await tc.as("sam", "viewer");
    expect(await admin.request("POST", "/api/v1/auth/revoke-sessions", { body: { user_id: "sam" } })).toEqual({
      revoked: 1,
    });
    await expect(sam.me()).rejects.toMatchObject({ code: "console.unauthorized" });
    const kim = await tc.as("kim", "viewer");
    for (let day = 0; day < 31; day++) {
      tc.clock.advance(24 * 3_600_000);
      await kim.me().catch(() => {});
    }
    await expect(kim.me()).rejects.toMatchObject({ code: "console.unauthorized" });
  });

  it("prunes users removed from console.yaml", async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-prune-"));
    try {
      fs.writeFileSync(path.join(home, "console.yaml"), 'users: { "a@x.com": viewer, "b@x.com": viewer }\n');
      const first = await createConsole({ home, env: {}, identityVault: memoryVault(), webRoot: false });
      await first.close();
      fs.writeFileSync(path.join(home, "console.yaml"), 'users: { "a@x.com": viewer }\n');
      const second = await createConsole({ home, env: {}, identityVault: memoryVault(), webRoot: false });
      expect(second.services.auth.users().map((u) => u.id)).toEqual(["a@x.com"]);
      await second.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("closes a live socket when its token is revoked", async () => {
    await using tc = await createTestConsole();
    const listening = await tc.app.listen({ host: "127.0.0.1", port: 0 });
    const { token } = await tc.app.services.auth.createToken("watcher", ["read"], { createdBy: "t" });
    const client = new ConsoleClient({ url: listening.url, token, WebSocket: WebSocket as never });
    const { ticket } = await client.request<{ ticket: string }>("POST", "/api/v1/live/ticket");
    const ws = new WebSocket(`${listening.url.replace("http", "ws")}/api/v1/live?ticket=${ticket}`);
    await new Promise((r) => ws.once("open", r));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    tc.app.services.auth.revokeToken("watcher");
    expect(await closed).toBe(4001);
  });
});

describe("sign-in links", () => {
  it("last 10 minutes and work once", async () => {
    await using tc = await createTestConsole();
    const auth = tc.app.services.auth;
    const first = await auth.mintSignIn();
    tc.clock.advance(9 * 60_000 + 59_000);
    await expect(auth.exchange(first)).resolves.toMatchObject({ user: { id: "local" } });
    await expect(auth.exchange(first)).rejects.toMatchObject({ code: "console.unauthorized" });
    const second = await auth.mintSignIn();
    tc.clock.advance(10 * 60_000 + 1);
    await expect(auth.exchange(second)).rejects.toMatchObject({ code: "console.unauthorized" });
  });
});
