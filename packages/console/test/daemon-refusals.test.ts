import { commandRunner, createSupervisor } from "@viewportai/daemon";
import { serve } from "@viewportai/daemon/server";
import { describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { toConsole } from "../src/daemons/hub.js";
import { DaemonRequestError } from "../src/daemons/transport.js";
import { ConsoleError } from "../src/errors.js";
import { memoryVault } from "../src/store/identity.js";

/** A daemon that answers with a refusal is the request's problem: its own code, a 4xx, its words (DESIGN 12). */
describe("daemon refusals", () => {
  const cases: [string, number][] = [
    ["daemon.invalid_request", 400],
    ["daemon.forbidden", 403],
    ["daemon.session_not_found", 404],
    ["daemon.idempotency_conflict", 409],
    ["daemon.approval_already_resolved", 409],
    ["daemon.runner_unavailable", 422],
    ["daemon.capacity", 429],
    ["daemon.shutting_down", 503],
    ["daemon.something_new", 422],
  ];
  for (const [code, status] of cases)
    it(`passes ${code} through as ${status}`, () => {
      const error = toConsole(
        new DaemonRequestError({ code, message: `words for ${code}`, details: { x: 1 } }),
        "vpd_a",
      );
      expect(error).toMatchObject({
        code,
        message: `words for ${code}`,
        status,
        details: { x: 1, daemon_id: "vpd_a" },
      });
      expect(error.toJSON()).toMatchObject({ code, message: `words for ${code}` });
    });

  it("keeps 502 for a daemon that answered with something that is not a daemon refusal", () => {
    const error = toConsole(new DaemonRequestError({ code: "channel.protocol_error", message: "garbage" }), "vpd_a");
    expect(error).toMatchObject({ code: "console.daemon_error", status: 502 });
    expect(new ConsoleError("console.daemon_offline", "x").status).toBe(503);
  });

  it("returns the daemon's own refusal for a session in /Users under child isolation, never a 502", async () => {
    const supervisor = createSupervisor({ runners: [commandRunner()] });
    const daemon = await serve(supervisor, { socket: false, direct: { host: "127.0.0.1", port: 0 }, name: "iso" });
    const app = await createConsole({ home: false, env: {}, identityVault: memoryVault(), webRoot: false });
    try {
      const { daemon: paired } = await app.daemons.pair((await daemon.pair({ directUrl: daemon.directUrl! })).link);
      const { token } = await app.tokens.create("ops", ["read", "control"]);
      const res = await app.fetch(
        new Request(`http://127.0.0.1:7071/api/v1/daemons/${paired.daemon_id}/sessions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            runner: "command",
            command: "echo",
            args: ["hi"],
            cwd: "/Users",
            terminal: false,
            idempotency_key: "iso-1",
          }),
        }),
      );
      const body = (await res.json()) as { code: string; message: string; details: { daemon: { message: string } } };
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(body.code).toMatch(/^daemon\./);
      expect(body.message).toBe(body.details.daemon.message);
    } finally {
      await app.close();
      await daemon.close();
      await supervisor.close();
    }
  });
});
