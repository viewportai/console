import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole, testSessionCwd, until } from "../src/testing/index.js";
import { terminalRunner } from "../src/testing/transport-contract.js";

/** SessionInfo.terminal (wire 3.6) reaches the API unchanged: the UI picks Terminal or pipe input from it. */
describe("SessionInfo.terminal through Console's API", () => {
  it("is true for a PTY session and false for a pipe session", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(
      createTestSupervisor({ runners: [terminalRunner("pty", true), terminalRunner("pipe", false)], clock: tc.clock }),
    );
    const cam = await tc.as("cam", "controller");
    const pty = await cam.sessions.start(daemon.daemon_id, { runner: "pty", cwd: testSessionCwd() });
    const pipe = await cam.sessions.start(daemon.daemon_id, { runner: "pipe", cwd: testSessionCwd() });
    const terminal = async (id: string) =>
      (
        await until(async () => {
          const s = (await cam.sessions.get(daemon.daemon_id, id)).session as { status: string; terminal?: boolean };
          return s.status === "running" ? s : undefined;
        })
      ).terminal;
    expect(await terminal(pty.id)).toBe(true);
    expect(await terminal(pipe.id)).toBe(false);
    const listed = await cam.sessions.list();
    expect(listed.sessions.find((s) => s.id === pty.id)).toMatchObject({ terminal: true });
  });
});
