import { createTestSupervisor } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";

/** A new link never silently replaces an existing pairing (its role is known only after pairing). */
describe("re-pairing an already paired daemon", () => {
  it("is refused without replace, previewed as already paired, and warns when the role goes down", async () => {
    await using tc = await createTestConsole();
    const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [] }));
    const admin = await tc.as("ada", "admin");
    const { link } = await daemon.offer({ role: "viewer" });

    const preview = await admin.daemons.preview(link);
    expect(preview).toMatchObject({ daemon_id: daemon.daemon_id, already_paired: { role: "controller" } });

    await expect(admin.request("POST", "/api/v1/daemons", { body: { link } })).rejects.toMatchObject({
      status: 409,
      code: "console.conflict",
      details: { reason: "already_paired", role: "controller" },
    });
    expect(tc.app.services.registry.get(daemon.daemon_id)?.role).toBe("controller");

    // The refusal happens before dialing, so the link is still unused and works with replace.
    const replaced = await admin.request<{ daemon: { role: string }; warnings: string[] }>("POST", "/api/v1/daemons", {
      body: { link, replace: true },
    });
    expect(replaced.daemon.role).toBe("viewer");
    expect(replaced.warnings.join(" ")).toMatch(/role changed from controller to viewer/);
  });
});
