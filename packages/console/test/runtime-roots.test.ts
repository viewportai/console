import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cwdReachesRoots, protectedRoots } from "../src/install-root.js";

/**
 * The cwd guard is only as good as its list of folders. These tests run the built CLI (`dist/`, from `make build`)
 * in a child process and check what it really does: every file Node loads while Console serves sits in a protected
 * folder, and `down` stops a live serve but never a pid a stale server.json names.
 */
const pkg = fs.realpathSync(path.resolve(import.meta.dirname, ".."));
const bin = path.join(pkg, "dist", "cli", "bin.js");
const preload = path.join(import.meta.dirname, "support", "record-loads.mjs");
const made: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = (base: string, prefix: string) => {
  const dir = fs.mkdtempSync(path.join(base, prefix));
  made.push(dir);
  return dir;
};
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of Object.keys(e))
    if (key.startsWith("VIEWPORT_") && key !== "VIEWPORT_DAEMON_HOMES_DIR") delete e[key];
  return e;
};

/** `serve` on a throwaway home (in your home directory: Console refuses temp homes), until it prints its link. */
async function serve(home: string, extra: Record<string, string> = {}, args: string[] = []) {
  if (!fs.existsSync(bin)) throw new Error(`${bin} is missing: run make build first.`);
  const child = spawn(
    process.execPath,
    [...args, bin, "serve", "--home", home, "--port", "0", "--no-pair", "--no-open"],
    { env: env(extra), stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  for (let i = 0; i < 300 && !/Sign in: /.test(output); i++) {
    if (child.exitCode !== null) throw new Error(`serve exited early:\n${output}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const url = /Viewport Console {2}(\S+)/.exec(output)?.[1];
  if (!url) throw new Error(`serve printed no URL:\n${output}`);
  return { child, url, output: () => output };
}

const exited = (child: ChildProcess) =>
  new Promise<number | null>((resolve) =>
    child.exitCode !== null ? resolve(child.exitCode) : child.once("exit", (code) => resolve(code)),
  );

function cli(home: string, ...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, [bin, "--home", home, ...args], {
      env: env(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.once("exit", (code) => resolve({ code, out }));
  });
}

describe("what Console really runs", () => {
  it("loads every file from a protected folder", async () => {
    const home = scratch(os.homedir(), ".vpc-loads-");
    const record = path.join(scratch(os.tmpdir(), "vpc-loads-"), "loaded.txt");
    const { child, url } = await serve(home, { VPC_RECORD_LOADS: record }, ["--import", preload]);
    // Lazy paths too: the web UI, the session probe, an authenticated route.
    await fetch(`${url}/`);
    await fetch(`${url}/api/v1/session`);
    child.kill("SIGTERM");
    await exited(child);
    const files = [...new Set(fs.readFileSync(record, "utf8").split("\n").filter(Boolean))];
    expect(files.length).toBeGreaterThan(20);
    const roots = protectedRoots();
    // The recorder itself lives in this checkout's test folder, which is protected like the rest.
    const outside = files.filter((f) => fs.existsSync(f) && cwdReachesRoots(f, roots) === undefined);
    expect(outside, `loaded from outside ${roots.join(", ")}`).toEqual([]);
  }, 30_000);
});

describe("viewport-console down", () => {
  it("never signals the pid of a stale server.json, and removes the file", async () => {
    const home = scratch(os.homedir(), ".vpc-down-");
    // Console exited without cleaning up (SIGKILL, OOM, reboot), and the OS gave its pid to something else.
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(bystander);
    fs.writeFileSync(
      path.join(home, "server.json"),
      JSON.stringify({ url: "http://127.0.0.1:9/", pid: bystander.pid, run: "old-run" }),
      { mode: 0o600 },
    );
    const { out } = await cli(home, "down");
    expect(out).toMatch(/nothing holds the home's lock.*signalled nothing/);
    expect(fs.existsSync(path.join(home, "server.json"))).toBe(false);
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
  }, 30_000);

  it("never signals when a Console holds the home but server.json names another process", async () => {
    const home = scratch(os.homedir(), ".vpc-down-");
    const { child, url } = await serve(home);
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(bystander);
    fs.writeFileSync(path.join(home, "server.json"), JSON.stringify({ url, pid: bystander.pid, run: "not-this-run" }), {
      mode: 0o600,
    });
    const { out } = await cli(home, "down");
    expect(out).toMatch(/not the one server.json names/);
    expect(bystander.exitCode).toBeNull();
    expect(child.exitCode).toBeNull();
  }, 30_000);

  it("stops a live serve", async () => {
    const home = scratch(os.homedir(), ".vpc-down-");
    const { child } = await serve(home);
    const { out } = await cli(home, "down");
    expect(out).toMatch(/Stopped \(pid \d+\)/);
    expect(await exited(child)).toBe(0);
    expect(fs.existsSync(path.join(home, "server.json"))).toBe(false);
  }, 30_000);
});
