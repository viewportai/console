import { callTool, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { ConsoleClient, type LiveMessage, liveMessageMatches } from "../src/client/index.js";
import { createTestConsole, until } from "../src/testing/index.js";

const runner = () =>
  fakeRunner("agent", [say("checking"), callTool("Bash", { command: "ls" }, { approval: true }), exit(0)]);

describe("client additions for the web UI", () => {
  it("signIn exchanges a sign-in token for a session, and logout ends it", async () => {
    await using tc = await createTestConsole({ publicUrl: undefined, port: 7071 });
    const link = await tc.app.signInLink();
    const token = new URL(link).hash.slice("#t=".length);
    const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("host", "127.0.0.1:7071");
      return tc.app.fetch(new Request(request, { headers }));
    }) as typeof globalThis.fetch;
    const { session, user } = await ConsoleClient.signIn("http://127.0.0.1:7071/", token, { fetch });
    expect(session).toMatch(/^vcs_/);
    expect(user.role).toBe("admin");
    const client = new ConsoleClient({ url: "http://127.0.0.1:7071", token: session, fetch });
    expect((await client.me()).role).toBe("admin");
    await client.logout();
    await expect(client.me()).rejects.toMatchObject({ status: 401 });
    // Single use.
    await expect(ConsoleClient.signIn("http://127.0.0.1:7071", token, { fetch })).rejects.toMatchObject({
      status: 401,
    });
  });

  it("inbox.query returns bound items, counts per source and clock skew per daemon", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [runner()] }));
    const admin = await tc.as("ana", "admin");
    await daemon.start("agent");
    await until(() => tc.inbox.items().length === 1);
    const page = await admin.inbox.query({ status: "pending" });
    expect(page.items).toHaveLength(1);
    expect(page.counts[daemon.daemon_id]).toBe(1);
    expect(page.clock_skew_ms[daemon.daemon_id]).toBeTypeOf("number");
    const result = await page.items[0]!.approve();
    expect(["decided", "accepted", "sending"]).toContain(result.outcome);
    const bound = admin.inbox.bind(page.items[0]!);
    expect(typeof bound.deny).toBe("function");
  });

  it("types the pair preview, runs, tokens and users", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ana", "admin");
    const { record } = await admin.tokens.create("ci", ["read"]);
    expect(record.name).toBe("ci");
    expect((await admin.tokens.list()).map((t) => t.scopes)).toEqual([["read"]]);
    expect((await admin.users.list()).find((u) => u.id === "ana")?.role).toBe("admin");
    expect(await admin.runs.list()).toEqual([]);
  });

  it("routes pushes only to subscriptions whose topic they belong to", () => {
    const item = { tenant: "acme" } as never;
    const session = { id: "ses_1" } as never;
    const inbox: LiveMessage = { type: "inbox.updated", item };
    const updated: LiveMessage = { type: "session.updated", daemon_id: "vpd_a", session };
    const event = { type: "event", daemon_id: "vpd_a", session_id: "ses_1", seq: 1, at: "", event: {} } as never;
    const lagged: LiveMessage = {
      type: "session.lagged",
      daemon_id: "vpd_a",
      session_id: "ses_2",
      skipped_from_seq: 1,
      resume_from_seq: 2,
    };
    const sessionTopic = { topic: "session", daemon_id: "vpd_a", session_id: "ses_1" } as const;
    expect(liveMessageMatches({ topic: "inbox" }, inbox)).toBe(true);
    expect(liveMessageMatches({ topic: "inbox", tenant: "acme" }, inbox)).toBe(true);
    expect(liveMessageMatches({ topic: "inbox", tenant: "other" }, inbox)).toBe(false);
    expect(liveMessageMatches({ topic: "daemons" }, inbox)).toBe(false);
    expect(liveMessageMatches({ topic: "daemons" }, updated)).toBe(true);
    expect(liveMessageMatches(sessionTopic, updated)).toBe(true);
    expect(liveMessageMatches({ ...sessionTopic, session_id: "ses_9" }, updated)).toBe(false);
    expect(liveMessageMatches(sessionTopic, event)).toBe(true);
    expect(liveMessageMatches({ topic: "daemons" }, event)).toBe(false);
    expect(liveMessageMatches(sessionTopic, lagged)).toBe(false);
    expect(liveMessageMatches({ topic: "daemons" }, { type: "daemon.updated", daemon: {} as never })).toBe(true);
    expect(liveMessageMatches({ topic: "inbox" }, { type: "result", ok: true })).toBe(false);
    expect(liveMessageMatches({ topic: "inbox" }, { type: "future.push" } as never)).toBe(true);
  });
});

describe("hitl sources through the client", () => {
  it("creates a console-protocol HITL source and rotates its secret", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ana", "admin");
    const created = await admin.sources.add({
      kind: "hitl",
      name: "refunds",
      reply_url: "http://127.0.0.1:3000/hitl/console",
    });
    expect(created.source.kind).toBe("hitl");
    expect(created.console_url ?? created.webhook?.url).toBeTruthy();
    const rotated = await admin.sources.rotateSecret(created.source.id);
    expect(rotated.console_url ?? rotated.webhook?.secret).toBeTruthy();
  });

  it("reads a hitl_store source's approvals as a page", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ana", "admin");
    await expect(admin.sources.approvals("src_missing")).rejects.toMatchObject({ status: 404 });
  });
});

describe("error bodies that are not JSON", () => {
  const client = (status: number, body: string, statusText = "") =>
    new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async () => new Response(body, { status, statusText })) as never,
    });
  it("carry the HTTP status and plain words, never the body", async () => {
    await expect(client(502, "<html>Bad gateway</html>", "Bad Gateway").me()).rejects.toMatchObject({
      status: 502,
      code: "console.unavailable",
      message: "Console answered 502 Bad Gateway without a JSON error.",
    });
    await expect(client(401, "nope").me()).rejects.toMatchObject({ status: 401, code: "console.unauthorized" });
    await expect(client(403, "x").me()).rejects.toMatchObject({ code: "console.forbidden" });
    await expect(client(404, "x").me()).rejects.toMatchObject({ code: "console.not_found" });
    await expect(client(429, "x").me()).rejects.toMatchObject({ code: "console.rate_limited" });
    await expect(client(501, "x").me()).rejects.toMatchObject({ code: "console.not_supported" });
    await expect(client(400, "x").me()).rejects.toMatchObject({ code: "console.invalid_request" });
    await expect(client(200, "not json").me()).rejects.toMatchObject({ status: 200, code: "console.invalid_response" });
  });
  it("keeps a JSON error's code, and survives a JSON body that is not an object", async () => {
    await expect(
      client(409, JSON.stringify({ code: "console.conflict", message: "taken" })).me(),
    ).rejects.toMatchObject({
      code: "console.conflict",
      message: "taken",
    });
    await expect(client(500, "null").me()).rejects.toMatchObject({ code: "console.internal" });
  });
});

describe("paging cursors", () => {
  it("returns next for the inbox and for receipts, and passes it back as after", async () => {
    const seen: string[] = [];
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/inbox")
          return new Response(
            JSON.stringify({
              items: [],
              next: url.searchParams.get("after") ? null : "c1",
              counts: {},
              clock_skew_ms: {},
            }),
          );
        return new Response(JSON.stringify({ receipts: [], next: "r2" }));
      }) as never,
    });
    expect((await client.inbox.query({ status: "approved" })).next).toBe("c1");
    expect((await client.inbox.query({ status: "approved", after: "c1" })).next).toBeNull();
    expect(await client.sources.receiptsPage("console", { after: "r1", limit: 50 })).toEqual({
      receipts: [],
      next: "r2",
    });
    expect(await client.receipts.list()).toEqual([]);
    expect(seen).toContain("/api/v1/inbox?status=approved&after=c1");
    expect(seen).toContain("/api/v1/sources/console/receipts?after=r1&limit=50");
  });
});
