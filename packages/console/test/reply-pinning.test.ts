import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedReplyFetch } from "../src/daemons/ssrf.js";

/**
 * HITL reply URLs (DESIGN 6.1): the send connects to the address it checked. A name that resolves to a public
 * address for the check and to metadata for the connect (DNS rebinding) is never dialed at the second address.
 */
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

async function gate(): Promise<{ port: number; hits: { host?: string; body: string }[] }> {
  const hits: { host?: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ ...(req.headers.host ? { host: req.headers.host } : {}), body });
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, hits };
}

describe("pinnedReplyFetch", () => {
  it("resolves once per send, checks it, and connects to exactly that address, keeping Host", async () => {
    const { port, hits } = await gate();
    const answers = [["127.0.0.1"], ["169.254.169.254"]];
    const asked: string[] = [];
    const send = pinnedReplyFetch({
      lookup: async (host) => {
        asked.push(host);
        return answers.shift() ?? [];
      },
    });
    const url = `http://gate.test:${port}/hitl/console`;
    const first = await send(url, { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    expect(hits).toEqual([{ host: `gate.test:${port}`, body: '{"a":1}' }]);
    expect(asked).toEqual(["gate.test"]);
    // The name now points at cloud metadata: refused before any connect, nothing reaches anywhere.
    await expect(send(url, { method: "POST", body: "{}" })).rejects.toMatchObject({
      code: "console.invalid_request",
      details: { reason: "reply_url_forbidden", address: "169.254.169.254" },
    });
    expect(hits).toHaveLength(1);
    expect(asked).toEqual(["gate.test", "gate.test"]);
  });

  it("fails the send when the name does not resolve, refuses private ranges without allow_private, and redirects", async () => {
    const unresolved = pinnedReplyFetch({ lookup: async () => Promise.reject(new Error("ENOTFOUND")) });
    await expect(unresolved("http://nowhere.test/hitl/console")).rejects.toMatchObject({
      code: "console.source_unreachable",
    });
    const lan = pinnedReplyFetch({ lookup: async () => ["10.0.0.5"] });
    await expect(lan("http://lan.test/hitl/console")).rejects.toMatchObject({
      details: { reason: "reply_url_private" },
    });
    const redirecting = http.createServer((_req, res) =>
      res.writeHead(302, { location: "http://169.254.169.254/" }).end(),
    );
    servers.push(redirecting);
    await new Promise<void>((r) => redirecting.listen(0, "127.0.0.1", r));
    const port = (redirecting.address() as AddressInfo).port;
    await expect(pinnedReplyFetch()(`http://127.0.0.1:${port}/hitl/console`)).rejects.toThrow(/redirect/);
  });
});
