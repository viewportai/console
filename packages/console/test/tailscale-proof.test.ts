import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type TailscaleLocalApi, type TailscaleWhois, tailscaleProof, tailscaleSocket } from "../src/auth/proxy.js";
import { createTestConsole, TEST_CONSOLE_URL } from "../src/testing/index.js";

/**
 * Tailscale mode (DESIGN 3.5): tailscaled's whois of the connection's `ip:port` proves who is calling. A connection
 * from this machine itself never gets an identity, and `tailscale serve`'s identity header counts only on loopback,
 * only when the deployment opted in.
 */

/** This machine in the tests: loopback plus its own tailnet addresses. */
const OWN = ["127.0.0.1", "::1", "100.64.0.1", "fd7a:115c:a1e0::1"];
const THIS_NODE = ["100.64.0.1/32", "fd7a:115c:a1e0::1/128"];

/** A fake LocalAPI: answers by exact `ip:port` (or bare address) and records what it was asked. */
function fakeLocalApi(answers: Record<string, TailscaleWhois>): TailscaleLocalApi & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    whois: async (address) => {
      asked.push(address);
      return answers[address];
    },
  };
}

const sam: TailscaleWhois = { login: "sam@example.com", nodeAddresses: ["100.64.0.7/32", "fd7a:115c:a1e0::7/128"] };
// The node owner, as whois names them for a connection from this machine's own tailnet address.
const owner: TailscaleWhois = { login: "owner@example.com", nodeAddresses: THIS_NODE };

describe("tailscaleProof", () => {
  const proofWith = (api: TailscaleLocalApi, trustServeHeaders = false) =>
    tailscaleProof(api, { trustServeHeaders, localAddresses: () => OWN });
  const req = (remoteAddress: string | undefined, remotePort?: number, headers: Record<string, string> = {}) => ({
    headers: new Headers(headers),
    remoteAddress,
    ...(remotePort === undefined ? {} : { remotePort }),
  });

  it("asks whois for ip:port, bracketing IPv6, and takes a remote node's login", async () => {
    const api = fakeLocalApi({ "100.64.0.7:41000": sam, "[fd7a:115c:a1e0::7]:41001": sam });
    const proof = proofWith(api);
    expect(await proof(req("100.64.0.7", 41000))).toBe("sam@example.com");
    expect(await proof(req("::ffff:100.64.0.7", 41000))).toBe("sam@example.com");
    expect(await proof(req("fd7a:115c:a1e0::7", 41001))).toBe("sam@example.com");
    expect(api.asked).toEqual(["100.64.0.7:41000", "100.64.0.7:41000", "[fd7a:115c:a1e0::7]:41001"]);
    // Another port of the same address is another connection: whois has no answer for it.
    expect(await proof(req("100.64.0.7", 41999))).toBeUndefined();
    expect(await proof(req(undefined, 1))).toBeUndefined();
    expect(await proof(req("not-an-ip", 1))).toBeUndefined();
  });

  it("never gives an identity to a connection from this machine's own tailnet address", async () => {
    // An agent on the host connects to Console bound on the tailnet IP: whois would name the node's owner.
    const api = fakeLocalApi({ "100.64.0.1:52000": owner, "[fd7a:115c:a1e0::1]:52001": owner });
    const proof = proofWith(api, true);
    expect(await proof(req("100.64.0.1", 52000, { "tailscale-user-login": "owner@example.com" }))).toBeUndefined();
    expect(await proof(req("fd7a:115c:a1e0::1", 52001))).toBeUndefined();
    expect(api.asked).toEqual([]);
    // Belt and braces: a remote-looking address whose node turns out to be this machine is refused too.
    const odd = fakeLocalApi({ "100.64.0.50:1": { login: "owner@example.com", nodeAddresses: THIS_NODE } });
    expect(await proofWith(odd)(req("100.64.0.50", 1))).toBeUndefined();
  });

  it("on loopback, takes a whois mapping to another node (tailscaled proxied it), never to this node", async () => {
    const api = fakeLocalApi({
      "127.0.0.1:40000": sam,
      "127.0.0.1:40001": owner,
      "127.0.0.1:40002": { login: "who@example.com" },
    });
    const proof = proofWith(api);
    // The proven mapping wins over whatever header the connection sends.
    expect(await proof(req("127.0.0.1", 40000, { "tailscale-user-login": "eve@example.com" }))).toBe("sam@example.com");
    expect(await proof(req("127.0.0.1", 40001))).toBeUndefined();
    // A mapping without node addresses cannot be told apart from this node: refused.
    expect(await proof(req("127.0.0.1", 40002))).toBeUndefined();
  });

  it("ignores tailscale serve's identity header unless trust_serve_headers is on, and then only on loopback", async () => {
    const api = fakeLocalApi({});
    const headers = { "tailscale-user-login": "sam@example.com" };
    const off = proofWith(api);
    expect(await off(req("127.0.0.1", 40100, headers))).toBeUndefined();
    expect(await off(req("::1", 40101, headers))).toBeUndefined();
    const on = proofWith(api, true);
    expect(await on(req("127.0.0.1", 40100, headers))).toBe("sam@example.com");
    expect(await on(req("::ffff:127.0.0.1", 40102, headers))).toBe("sam@example.com");
    expect(await on(req("::1", undefined, headers))).toBe("sam@example.com");
    expect(await on(req("127.0.0.1", 40103))).toBeUndefined();
    expect(await on(req("127.0.0.1", 40104, { "tailscale-user-login": "  " }))).toBeUndefined();
    // Never from a non-loopback address, where whois alone decides.
    expect(await on(req("100.64.0.8", 40105, headers))).toBeUndefined();
    expect(await on(req("192.168.1.20", 40106, headers))).toBeUndefined();
    // A loopback connection with a mapping to this node falls back to the header only when trusted.
    const self = fakeLocalApi({ "127.0.0.1:40107": owner });
    expect(await proofWith(self, true)(req("127.0.0.1", 40107, headers))).toBe("sam@example.com");
    expect(await proofWith(self)(req("127.0.0.1", 40107, headers))).toBeUndefined();
  });
});

describe("tailscale mode in Console", () => {
  it("refuses this machine's own tailnet address and loopback headers by default", async () => {
    const api = fakeLocalApi({ "100.64.0.7:41000": sam, "100.64.0.1:52000": owner });
    await using tc = await createTestConsole({
      auth: "tailscale",
      tailscale: api,
      localAddresses: () => OWN,
      config: { users: { "sam@example.com": "controller", "owner@example.com": "admin" } },
    });
    const call = (remoteAddress: string, remotePort: number, headers: Record<string, string> = {}) =>
      tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers }), { remoteAddress, remotePort });
    const me = await call("100.64.0.7", 41000);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: "sam@example.com", role: "controller" });
    expect((await call("100.64.0.1", 52000)).status).toBe(401);
    expect((await call("127.0.0.1", 40000, { "tailscale-user-login": "owner@example.com" })).status).toBe(401);
    const probe = await tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/session`), {
      remoteAddress: "100.64.0.1",
      remotePort: 52000,
    });
    expect(await probe.json()).toEqual({ signed_in: false, auth_mode: "tailscale" });
  });

  it("with trust_serve_headers, signs in tailscale serve's loopback requests, and doctor warns", async () => {
    await using tc = await createTestConsole({
      auth: "tailscale",
      tailscale: fakeLocalApi({}),
      localAddresses: () => OWN,
      config: {
        auth: { mode: "tailscale", tailscale: { trust_serve_headers: true } },
        users: { "sam@example.com": "admin" },
      },
    });
    const me = await tc.app.fetch(
      new Request(`${TEST_CONSOLE_URL}/api/v1/me`, { headers: { "tailscale-user-login": "sam@example.com" } }),
      { remoteAddress: "127.0.0.1", remotePort: 40100 },
    );
    expect(me.status).toBe(200);
    const doctor = await tc.app.fetch(
      new Request(`${TEST_CONSOLE_URL}/api/v1/doctor`, { headers: { "tailscale-user-login": "sam@example.com" } }),
      { remoteAddress: "127.0.0.1", remotePort: 40101 },
    );
    expect(((await doctor.json()) as { warnings: string[] }).warnings.join(" ")).toMatch(
      /trust_serve_headers is on: any process on this machine .* Tailscale-User-Login/,
    );
  });

  it("passes the real TCP peer's ip:port to whois", async () => {
    const api = fakeLocalApi({});
    await using tc = await createTestConsole({ auth: "tailscale", tailscale: api, localAddresses: () => OWN });
    const listening = await tc.app.listen({ host: "127.0.0.1", port: 0 });
    const res = await fetch(`${listening.url}/api/v1/me`, { headers: { "tailscale-user-login": "sam@example.com" } });
    expect(res.status).toBe(401);
    expect(api.asked).toHaveLength(1);
    expect(api.asked[0]).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(api.asked[0]).not.toBe(`127.0.0.1:${new URL(listening.url).port}`);
  });
});

describe("tailscaleSocket", () => {
  it("reads the login and the node's addresses from LocalAPI whois", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-ts-"));
    const socketPath = path.join(dir, "ts.sock");
    const asked: string[] = [];
    const server = http.createServer((req, res) => {
      asked.push(req.url ?? "");
      const addr = new URL(req.url ?? "", "http://x").searchParams.get("addr");
      if (addr === "100.64.0.7:41000") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ Node: { Addresses: ["100.64.0.7/32"] }, UserProfile: { LoginName: "sam@example.com" } }),
        );
      } else {
        res.writeHead(404);
        res.end("no match");
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const api = tailscaleSocket(socketPath);
      expect(await api.whois("100.64.0.7:41000")).toEqual({
        login: "sam@example.com",
        nodeAddresses: ["100.64.0.7/32"],
      });
      expect(await api.whois("100.64.0.8:1")).toBeUndefined();
      expect(asked[0]).toBe("/localapi/v0/whois?addr=100.64.0.7%3A41000");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
