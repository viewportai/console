// The real-start smoke (CI, and by hand after `make build`): start `viewport-console serve` with a temporary --home,
// wait for /health, sign in through the API with the printed single-use link, then GET the app: index.html and one
// hashed asset must answer 200, and nothing may answer 5xx. The temporary home is removed afterwards.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const home = mkdtempSync(join(os.homedir(), ".vpc-smoke-"));
const bin = join(root, "packages", "console", "dist", "cli", "bin.js");
const args = [bin, "serve", "--home", home, "--port", "0", "--no-open", "--no-pair", "--no-sources"];
const child = spawn(process.execPath, ["--no-warnings", ...args], { stdio: ["ignore", "pipe", "pipe"] });
let output = "";
child.stdout.on("data", (d) => (output += d));
child.stderr.on("data", (d) => (output += d));

const fail = (message) => {
  console.log(`FAIL smoke: ${message}\n${output}`);
  child.kill();
  rmSync(home, { recursive: true, force: true });
  process.exit(1);
};
const expectOk = async (what, res, status = 200) => {
  if (res.status >= 500) fail(`${what} answered ${res.status}`);
  if (res.status !== status) fail(`${what} answered ${res.status}, expected ${status}`);
  return res;
};

const deadline = Date.now() + 30_000;
let base;
let token;
while (Date.now() < deadline && !(base && token)) {
  base ??= /Viewport Console\s+(http:\/\/\S+)/.exec(output)?.[1];
  token ??= /login#t=(\S+)/.exec(output)?.[1];
  if (child.exitCode !== null) fail(`serve exited with ${child.exitCode}`);
  await new Promise((r) => setTimeout(r, 100));
}
if (!base || !token) fail("serve printed no URL or sign-in link within 30 s");

await expectOk("/health", await fetch(`${base}/health`));
const login = await expectOk(
  "POST /api/v1/login",
  await fetch(`${base}/api/v1/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ token }),
  }),
  201,
);
const { session } = await login.json();
const me = await expectOk(
  "/api/v1/me",
  await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${session}` } }),
);
if ((await me.json()).role !== "admin") fail("/api/v1/me is not the local admin");
const index = await expectOk("GET /", await fetch(`${base}/`));
const html = await index.text();
const asset = /(?:src|href)="(\/assets\/[^"]+)"/.exec(html)?.[1];
if (!asset) fail("index.html references no /assets/ file (is the web UI built?)");
await expectOk(`GET ${asset}`, await fetch(`${base}${asset}`));
const route = await expectOk("GET /sessions/x", await fetch(`${base}/sessions/x`));
if (!(route.headers.get("content-type") ?? "").includes("text/html")) fail("a route did not fall back to index.html");

child.kill();
await new Promise((r) => child.once("exit", r));
rmSync(home, { recursive: true, force: true });
console.log(`pass smoke: serve started, /health, sign-in, /api/v1/me, index.html and ${asset} answered 200`);
