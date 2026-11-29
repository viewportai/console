import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { installRoot } from "../src/install-root.js";
import { createTestConsole } from "../src/testing/index.js";

/** Console's own code is not protected from agent writes by any daemon yet: doctor names the install and says so. */
describe("Console's install root", () => {
  const pkg = fs.realpathSync(path.resolve(import.meta.dirname, ".."));

  it("is the @viewportai/console package the code runs from, found from the module path, not the cwd", () => {
    expect(installRoot()).toBe(pkg);
    expect(installRoot(path.join(pkg, "src", "server"))).toBe(pkg);
    // Outside the package (another project's package.json on the way up does not count): none.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-install-"));
    try {
      fs.writeFileSync(path.join(elsewhere, "package.json"), JSON.stringify({ name: "@viewportai/console-lookalike" }));
      expect(installRoot(elsewhere)).toBeUndefined();
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("doctor reports it as not protected from agent writes, with what to do", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const report = (await admin.doctor()) as { install_root: string; install_protected: boolean; warnings: string[] };
    expect(report.install_root).toBe(pkg);
    expect(report.install_protected).toBe(false);
    expect(report.warnings.join(" ")).toContain(
      `Console's install (${pkg}) is not protected from agent writes: no daemon denies them yet.`,
    );
    expect(report.warnings.join(" ")).toMatch(/Keep Console's install outside every session's working directory/);
  });
});
