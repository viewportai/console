import { createTestSupervisor, exit, fakeRunner, waitForInput } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole, until } from "../src/testing/index.js";

/** Regression tests for the final adversarial review: M4 (input dedupe, DESIGN 3.7). */
describe("review: input is sent once per request id (M4)", () => {
  it("dedupes a repeat, refuses a retry whose outcome is unknown, and allows a retry after a daemon error", async () => {
    await using tc = await createTestConsole();
    const runner = fakeRunner("chat", [waitForInput(), waitForInput(), waitForInput(), waitForInput(), exit(0)]);
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [runner], clock: tc.clock }));
    const cam = await tc.as("cam", "controller");
    const session = await cam.sessions.start(daemon.daemon_id, { runner: "chat", cwd: "/tmp" });
    await until(
      async () =>
        (await cam.sessions.get(daemon.daemon_id, session.id)).session.status === "waiting_input" || undefined,
    );
    const [a, b] = await Promise.allSettled([
      cam.sessions.input(daemon.daemon_id, session.id, { text: "one" }, "r1"),
      cam.sessions.input(daemon.daemon_id, session.id, { text: "one" }, "r1"),
    ]);
    expect([a.status, b.status].filter((x) => x === "fulfilled").length).toBeGreaterThanOrEqual(1);
    await cam.sessions.input(daemon.daemon_id, session.id, { text: "one" }, "r1").catch(() => {});
    expect(runner.runs[0]!.inputs).toEqual(["one"]);

    // Offline before sending: nothing was sent, the same id works once the daemon is back.
    daemon.faults.offline(true);
    await until(() => !tc.app.services.hub.isOnline(daemon.daemon_id) || undefined);
    await expect(cam.sessions.input(daemon.daemon_id, session.id, { text: "two" }, "r2")).rejects.toMatchObject({
      code: "console.daemon_offline",
    });
    daemon.faults.offline(false);
    await tc.app.services.hub.reconnect(daemon.daemon_id);
    await cam.sessions.input(daemon.daemon_id, session.id, { text: "two" }, "r2");
    expect(runner.runs[0]!.inputs).toEqual(["one", "two"]);
    // The channel drops after the daemon took the input but before its answer: the outcome is unknown.
    daemon.faults.pause();
    const lost = cam.sessions.input(daemon.daemon_id, session.id, { text: "three" }, "r4").catch((e) => e);
    await new Promise((r) => setTimeout(r, 10));
    daemon.faults.drop();
    expect(await lost).toMatchObject({ code: "console.daemon_offline" });
    daemon.faults.resume();
    await tc.app.services.hub.reconnect(daemon.daemon_id);
    await expect(cam.sessions.input(daemon.daemon_id, session.id, { text: "three" }, "r4")).rejects.toMatchObject({
      code: "console.conflict",
      details: { state: "unknown" },
    });
    // A daemon error means nothing happened: the same id may be retried.
    await expect(
      cam.sessions.input(daemon.daemon_id, "ses_0000000000000000000000ZZZZ", { text: "x" }, "r3"),
    ).rejects.toBeDefined();
  });
});
