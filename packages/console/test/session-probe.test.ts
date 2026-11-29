import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { createTestConsole, TEST_CONSOLE_URL } from "../src/testing/index.js";

type Probe = { signed_in: boolean; auth_mode: string; me?: Record<string, unknown> };

/** GET /api/v1/session never answers 401: a signed-out page can ask without a failed request in the browser. */
describe("GET /api/v1/session", () => {
  it("local mode: no bearer, a bad bearer and a good session", async () => {
    await using tc = await createTestConsole();
    const probe = (headers: Record<string, string> = {}) =>
      tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/session`, { headers }));
    const signedOut: Record<string, string>[] = [
      {},
      { authorization: "Bearer vcs_nope" },
      { authorization: "Bearer garbage" },
    ];
    for (const headers of signedOut) {
      const res = await probe(headers);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ signed_in: false, auth_mode: "local" });
    }
    const dana = await tc.as("dana", "controller");
    const me = await dana.me();
    expect(await dana.request<Probe>("GET", "/api/v1/session")).toEqual({ signed_in: true, auth_mode: "local", me });
    // Every other route keeps its 401.
    expect((await tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/me`))).status).toBe(401);
    // Host checks still apply.
    expect((await tc.app.fetch(new Request("http://evil.example/api/v1/session"))).status).toBe(421);
  });

  it("header mode: a forged identity header without the proxy secret is signed out", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "dana@example.com": "controller" },
      },
    });
    const probe = async (headers: Record<string, string>, remoteAddress = "10.1.2.3") =>
      (await (
        await tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/session`, { headers }), { remoteAddress })
      ).json()) as Probe;
    expect(await probe({ "x-forwarded-email": "dana@example.com" })).toEqual({ signed_in: false, auth_mode: "header" });
    const good = await probe({ "x-viewport-proxy-secret": "s".repeat(32), "x-forwarded-email": "dana@example.com" });
    expect(good).toMatchObject({
      signed_in: true,
      auth_mode: "header",
      me: { id: "dana@example.com", role: "controller" },
    });
  });

  it("tailscale mode: whois of the connecting address decides", async () => {
    await using tc = await createTestConsole({
      auth: "tailscale",
      tailscale: { whois: async (address) => (address === "100.64.0.7" ? { login: "sam@example.com" } : undefined) },
      config: { users: { "sam@example.com": "admin" } },
    });
    const probe = async (remoteAddress: string) =>
      (await (
        await tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/session`), { remoteAddress })
      ).json()) as Probe;
    expect(await probe("100.64.0.7")).toMatchObject({ signed_in: true, me: { id: "sam@example.com" } });
    expect(await probe("100.64.0.8")).toEqual({ signed_in: false, auth_mode: "tailscale" });
  });

  it("cloudflare-access mode: a valid JWT signs in, a bad one does not", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    await using tc = await createTestConsole({
      auth: "cloudflare-access",
      cloudflareKeys: createLocalJWKSet({ keys: [jwk] }),
      config: {
        auth: { mode: "cloudflare-access", cloudflare_access: { team: "acme", audience: "aud-1" } },
        users: { "ops@acme.com": "viewer" },
      },
    });
    const token = await new SignJWT({ email: "ops@acme.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://acme.cloudflareaccess.com")
      .setAudience("aud-1")
      .setExpirationTime("5m")
      .sign(privateKey);
    const probe = async (jwt: string) =>
      (await (
        await tc.app.fetch(
          new Request(`${TEST_CONSOLE_URL}/api/v1/session`, { headers: { "cf-access-jwt-assertion": jwt } }),
        )
      ).json()) as Probe;
    expect(await probe(token)).toMatchObject({ signed_in: true, me: { id: "ops@acme.com", role: "viewer" } });
    expect(await probe("not.a.jwt")).toEqual({ signed_in: false, auth_mode: "cloudflare-access" });
  });
});

describe("the session probe's limit", () => {
  it("limits signed-out probes per peer, never signed-in users behind one proxy address", async () => {
    await using tc = await createTestConsole({
      auth: "header",
      proxySecret: "s".repeat(32),
      config: {
        auth: {
          mode: "header",
          header: { identity_header: "x-forwarded-email", trusted_proxies: ["10.0.0.0/8"], secret_env: "X" },
        },
        users: { "dana@example.com": "viewer", "sam@example.com": "viewer" },
      },
    });
    const probe = (headers: Record<string, string>) =>
      tc.app.fetch(new Request(`${TEST_CONSOLE_URL}/api/v1/session`, { headers }), { remoteAddress: "10.0.0.1" });
    const as = (email: string) => ({ "x-viewport-proxy-secret": "s".repeat(32), "x-forwarded-email": email });
    for (let i = 0; i < 150; i++)
      expect((await probe(as(i % 2 ? "dana@example.com" : "sam@example.com"))).status).toBe(200);
    for (let i = 0; i < 120; i++) expect((await probe({})).status).toBe(200);
    expect((await probe({})).status).toBe(429);
    expect((await probe(as("dana@example.com"))).status).toBe(200);
  });
});
