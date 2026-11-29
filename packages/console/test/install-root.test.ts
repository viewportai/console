import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestSupervisor, exit, fakeRunner } from "@viewportai/daemon/testing";
import { describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { inProcessDaemon, inProcessNetwork } from "../src/daemons/in-process.js";
import { checkoutRoot, cwdReachesRoots, installRoot, installTempRoot, protectedRoots } from "../src/install-root.js";
import { memoryVault } from "../src/store/identity.js";
import { createTestConsole } from "../src/testing/index.js";

/**
 * Console's own code is not protected from agent writes by any daemon yet. Console refuses a session whose cwd
 * reaches any folder of code it runs (its checkout, node_modules, the linked sibling packages), whatever the daemon,
 * comparing by device and inode, and doctor lists those folders.
 */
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

  const workspace = fs.realpathSync(path.resolve(pkg, "..", ".."));
  const linked = (name: string) => fs.realpathSync(path.join(pkg, "node_modules", ...name.split("/")));
  const siblings = ["@viewportai/core", "@viewportai/hitl", "@viewportai/daemon"].map(linked);

  it("are the checkouts of Console and of everything it resolves or links, outermost only", () => {
    const roots = protectedRoots();
    expect(roots).toContain(workspace);
    // Each linked sibling is protected whole (core/ for core/ts), its node_modules and their dependencies included.
    const viewer = fs.realpathSync(
      path.join(workspace, "packages", "web", "node_modules", "@viewportai", "evals-viewer"),
    );
    for (const linkedPkg of [...siblings, viewer]) {
      const checkout = checkoutRoot(linkedPkg);
      expect(
        roots.some((r) => checkout === r || checkout.startsWith(`${r}${path.sep}`)),
        checkout,
      ).toBe(true);
      if (!linkedPkg.split(path.sep).includes("node_modules")) {
        expect(fs.existsSync(path.join(checkout, "node_modules")) || linkedPkg === checkout).toBe(true);
      }
    }
    for (const r of roots) expect(roots.some((o) => o !== r && r.startsWith(`${o}${path.sep}`))).toBe(false);
  });

  it("bound a package by its checkout, its node_modules, and never your home directory", () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpc-home-")));
    try {
      // A dotfiles repo in the home: a package without a checkout of its own stays just itself.
      fs.mkdirSync(path.join(home, ".git"));
      const loose = path.join(home, "src", "tool");
      fs.mkdirSync(loose, { recursive: true });
      expect(checkoutRoot(loose, home)).toBe(loose);
      // A checkout with a lockfile: the checkout, not the package folder inside it.
      const repo = path.join(home, "src", "core");
      fs.mkdirSync(path.join(repo, "ts"), { recursive: true });
      fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "");
      expect(checkoutRoot(path.join(repo, "ts"), home)).toBe(repo);
      // An installed package: the top-most node_modules.
      const installed = path.join(home, "app", "node_modules", ".pnpm", "x@1", "node_modules", "x");
      expect(checkoutRoot(installed, home)).toBe(path.join(home, "app", "node_modules"));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuse a cwd that is, contains or sits inside one, by inode, through symlinks and case", () => {
    const roots = protectedRoots();
    const reaches = (cwd: string) => cwdReachesRoots(cwd, roots) !== undefined;
    const pnpm = path.join(workspace, "node_modules", ".pnpm");
    for (const cwd of [workspace, pkg, path.join(pkg, "dist"), pnpm, path.dirname(workspace), "/"])
      expect(reaches(cwd), cwd).toBe(true);
    for (const sibling of siblings) {
      expect(reaches(sibling), sibling).toBe(true);
      // Its dependencies (core/node_modules/.pnpm/...): Console loads them too.
      const deps = path.join(checkoutRoot(sibling), "node_modules");
      if (fs.existsSync(deps)) expect(reaches(deps), deps).toBe(true);
      // The sibling's repo (core/ for core/ts): a coding agent there could rewrite core/ts/dist.
      expect(reaches(path.dirname(sibling)), path.dirname(sibling)).toBe(true);
    }
    // A cwd that does not exist yet is judged by its nearest existing folder: inside a root is refused.
    expect(reaches(path.join(pkg, "not", "yet"))).toBe(true);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-cwd-"));
    try {
      expect(reaches(tmp)).toBe(false);
      expect(reaches(path.join(tmp, "not", "yet"))).toBe(false);
      fs.symlinkSync(pkg, path.join(tmp, "to-console"));
      fs.symlinkSync(path.dirname(workspace), path.join(tmp, "to-parent"));
      expect(reaches(path.join(tmp, "to-console"))).toBe(true);
      expect(reaches(path.join(tmp, "to-console", "src"))).toBe(true);
      expect(reaches(path.join(tmp, "to-parent"))).toBe(true);
      // A case-insensitive volume (APFS by default): another spelling of the same folder is the same inode.
      const upper = pkg.toUpperCase();
      const insensitive = upper !== pkg && fs.existsSync(upper) && fs.statSync(upper).ino === fs.statSync(pkg).ino;
      if (insensitive) {
        expect(reaches(upper)).toBe(true);
        expect(reaches(path.join(path.dirname(workspace).toUpperCase(), path.basename(workspace)))).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("knows when a folder sits in an agent-writable temp folder", () => {
    expect(installTempRoot("/tmp/console/packages/console")).toBeDefined();
    expect(installTempRoot("/private/tmp/x")).toBeDefined();
    expect(installTempRoot("/var/folders/ab/T/console")).toBeDefined();
    expect(installTempRoot(path.join(os.tmpdir(), "console"))).toBeDefined();
    expect(installTempRoot(path.join(os.homedir(), "src", "console"), "/nowhere-tmp")).toBeUndefined();
  });

  it("guard every daemon's sessions: link-paired, after a restart, with no local pairing at all", async () => {
    const network = inProcessNetwork();
    const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [exit(0)])] });
    // Not marked local: Console cannot tell it runs on this machine.
    const daemon = inProcessDaemon(supervisor, { name: "same-machine" });
    await network.add(daemon);
    const vault = memoryVault();
    // A home on disk, so the pairing survives the restart below.
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-guard-"));
    const open = () => createConsole({ home, env: {}, network, identityVault: vault, webRoot: false });
    let app = await open();
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-project-"));
    try {
      const { daemon: paired } = await app.daemons.pair((await daemon.offer({ role: "controller" })).link);
      const check = async (cwd: string, key: string) => {
        const token = (await app.services.auth.createToken(`ops-${key}`, ["read", "control"], { createdBy: "t" }))
          .token;
        return app.fetch(
          new Request(`http://127.0.0.1:7071/api/v1/daemons/${paired.daemon_id}/sessions`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ runner: "agent", cwd, idempotency_key: key }),
          }),
        );
      };
      const refused = [pkg, path.join(pkg, "dist"), path.join(workspace, "node_modules", ".pnpm"), ...siblings];
      for (const [i, cwd] of refused.entries()) {
        const res = await check(cwd, `a${i}`);
        expect(res.status, cwd).toBe(400);
        expect(await res.json()).toMatchObject({
          code: "console.invalid_request",
          details: { reason: "cwd_reaches_console_install" },
        });
      }
      const ok = await check(project, "ok");
      expect(ok.status, await ok.clone().text()).toBe(201);
      // A fresh Console on the same store, with no local pairing this run: still guarded.
      await app.close();
      app = await open();
      const again = await check(pkg, "b0");
      expect(again.status).toBe(400);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      await app.close();
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("doctor lists every protected root and says they are not protected from agent writes", async () => {
    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const report = (await admin.doctor()) as {
      install_root: string;
      protected_roots: string[];
      install_protected: boolean;
      warnings: string[];
    };
    expect(report.install_root).toBe(pkg);
    expect(report.protected_roots).toEqual(protectedRoots());
    expect(report.install_protected).toBe(false);
    const text = report.warnings.join(" ");
    expect(text).toContain("Console's code is not protected from agent writes: no daemon denies them yet.");
    for (const root of report.protected_roots) expect(text).toContain(root);
  });
});
