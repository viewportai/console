import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole, until } from "../src/testing/index.js";

/** DESIGN 4.6: an online daemon is seen now; an offline one shows when traffic last arrived. */
describe("a daemon's last_seen_at", () => {
  it("is fresh while online and keeps the last traffic time once offline", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [], clock: tc.clock }));
    const admin = await tc.as("ada", "admin");
    await tc.advance(10 * 60_000);
    const online = (
      await admin.request<{ daemons: { last_seen_at: string; online: boolean }[] }>("GET", "/api/v1/daemons")
    ).daemons[0]!;
    expect(online.online).toBe(true);
    expect(online.last_seen_at).toBe(new Date(tc.clock.now()).toISOString());

    // Traffic refreshes the stored value (at most once a minute).
    await tc.app.services.hub.request(daemon.daemon_id, { type: "ping" });
    const stored = tc.app.services.registry.get(daemon.daemon_id)!.last_seen_at;
    expect(stored).toBe(new Date(tc.clock.now()).toISOString());

    daemon.faults.offline(true);
    await until(() => !tc.app.services.hub.isOnline(daemon.daemon_id) || undefined);
    await tc.advance(5 * 60_000);
    const offline = (
      await admin.request<{ daemons: { last_seen_at: string; online: boolean }[] }>("GET", "/api/v1/daemons")
    ).daemons[0]!;
    expect(offline.online).toBe(false);
    expect(offline.last_seen_at).toBe(stored);
    daemon.faults.offline(false);
  });
});
