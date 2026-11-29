// Regenerate the README visuals from the real software: Console's built `serve`, a real Viewport Daemon paired over
// Direct, a real Python HITL gate on Console's channel, and an Evals results directory written by Viewport Evals.
// Playwright drives system Chrome (channel "chrome") in light and dark; PNGs go through pngquant when it is installed.
//
//   make build && node packages/web/scripts/capture-visuals.mjs --daemon ../daemon [--out docs/assets]
//
// --daemon is a built Viewport Daemon checkout (dist/cli/bin.js). Needs uv for the gate (examples/python resolves
// ../hitl and ../core from source), zsh for the terminal session, and Google Chrome.
//
// Neutral identity: the daemon and its shell run with HOME=/tmp/demo, USER=demo and a "demo@demo" prompt, the
// daemon is named build-box. Console and the daemon get their own throwaway homes and a free port each; every
// process this script starts is stopped and every directory it created is removed on exit, Ctrl-C or a failure.
// The whole run is bounded (3 minutes).
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { ConsoleClient } from "@viewportai/console/client";

const root = path.resolve(import.meta.dirname, "../../..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const daemonDir = path.resolve(arg("daemon", path.join(root, "..", "daemon")));
const out = path.resolve(arg("out", path.join(root, "docs", "assets")));
const daemonBin = path.join(daemonDir, "dist", "cli", "bin.js");
const consoleBin = path.join(root, "packages", "console", "dist", "cli", "bin.js");
for (const [what, file] of [
  ["the daemon (build it: pnpm install && pnpm build in the checkout)", daemonBin],
  ["Console (make build)", consoleBin],
])
  if (!fs.existsSync(file)) throw new Error(`Missing ${what}: ${file}`);

// ---- ownership: every child and directory, released on any exit ------------------------------------------------
const DEMO = "/tmp/demo";
if (fs.existsSync(DEMO)) throw new Error(`${DEMO} exists; remove it or wait for the other capture to finish`);
const children = [];
const dirs = [];
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const c of children.reverse()) if (c.exitCode === null && c.signalCode === null) c.kill("SIGTERM");
  // The daemon stops its sessions on SIGTERM; give everything a moment, then make sure.
  const until = Date.now() + 3000;
  while (Date.now() < until && children.some((c) => c.exitCode === null && c.signalCode === null))
    spawnSync("sleep", ["0.1"]);
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
const deadline = setTimeout(() => {
  console.error("capture-visuals: timed out after 3 minutes");
  process.exit(1);
}, 180_000);

function own(command, args, options) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
  children.push(child);
  child.output = "";
  child.stdout.on("data", (d) => (child.output += d));
  child.stderr.on("data", (d) => (child.output += d));
  return child;
}
async function waitFor(what, check, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// ---- the demo machine: a home, a shell prompt and a small project ----------------------------------------------
fs.mkdirSync(DEMO);
dirs.push(DEMO);
const shop = path.join(DEMO, "shop");
fs.mkdirSync(path.join(shop, "src"), { recursive: true });
fs.mkdirSync(path.join(shop, "test"));
fs.writeFileSync(path.join(DEMO, ".zshrc"), "PROMPT='%F{green}demo@demo%f %F{blue}%1~%f %# '\nunsetopt BEEP\n");
fs.writeFileSync(path.join(shop, "package.json"), `${JSON.stringify({ name: "shop", type: "module" }, null, 2)}\n`);
fs.writeFileSync(
  path.join(shop, "src", "refunds.js"),
  `export const LIMIT = 50;

export function refund(order, amount) {
  if (amount <= 0) throw new Error("amount must be positive");
  if (order.refunded) throw new Error("order already refunded");
  return { order: order.id, amount, needsApproval: amount > LIMIT };
}
`,
);
fs.writeFileSync(
  path.join(shop, "test", "refunds.test.js"),
  `import assert from "node:assert/strict";
import { test } from "node:test";
import { refund } from "../src/refunds.js";

test("a small refund runs without approval", () => {
  assert.equal(refund({ id: "A-2041" }, 20).needsApproval, false);
});
test("a refund over the limit needs approval", () => {
  assert.equal(refund({ id: "A-2042" }, 900).needsApproval, true);
});
test("an order is refunded once", () => {
  assert.throws(() => refund({ id: "A-2043", refunded: true }, 10), /already refunded/);
});
test("a refund is positive", () => {
  assert.throws(() => refund({ id: "A-2044" }, 0), /positive/);
});
`,
);

// ---- Console -----------------------------------------------------------------------------------------------
const consoleHome = fs.mkdtempSync(path.join(os.homedir(), ".vpc-capture-")); // Console refuses a temp-dir home
dirs.push(consoleHome);
const cli = (...args) =>
  spawnSync(process.execPath, ["--no-warnings", consoleBin, "--home", consoleHome, ...args], { encoding: "utf8" });
const server = own(process.execPath, [
  "--no-warnings",
  consoleBin,
  "serve",
  "--home",
  consoleHome,
  "--port",
  "0",
  "--no-open",
  "--no-pair",
  "--no-sources",
]);
const base = await waitFor("Console", () => /Viewport Console\s+(http:\/\/\S+)/.exec(server.output)?.[1]);
const link = await waitFor("a sign-in link", () => /login#t=(\S+)/.exec(server.output)?.[1]);
const { session: bearer } = await ConsoleClient.signIn(base, link);
const vc = new ConsoleClient({ url: base, token: bearer });

// Evals: a results directory written by Viewport Evals (the browse-eval-run example's), copied.
const results = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-capture-evals-"));
dirs.push(results);
fs.cpSync(path.join(root, "examples", "ts", "browse-eval-run", "results"), results, { recursive: true });
const evals = cli("sources", "add", "evals", results, "--name", "support-agent", "--json");
if (evals.status !== 0) throw new Error(`sources add evals: ${evals.stderr}`);

// ---- the daemon, paired over Direct on a free port ------------------------------------------------------------
const vpdHome = path.join(DEMO, ".vpd");
const zsh = spawnSync("sh", ["-c", "command -v zsh"], { encoding: "utf8" }).stdout.trim();
const demoEnv = {
  PATH: process.env.PATH,
  HOME: DEMO,
  USER: "demo",
  LOGNAME: "demo",
  SHELL: zsh,
  ZDOTDIR: DEMO,
  TERM: "xterm-256color",
  LANG: "en_US.UTF-8",
};
const daemon = own(
  process.execPath,
  [
    daemonBin,
    "serve",
    "--home",
    vpdHome,
    "--name",
    "build-box",
    "--direct",
    "127.0.0.1:0",
    "--console",
    base,
    "--sandbox-allow-exec",
    path.dirname(process.execPath),
  ],
  { env: demoEnv, cwd: DEMO },
);
await waitFor("the daemon", () => fs.existsSync(path.join(vpdHome, "daemon.json")) || daemon.exitCode !== null);
if (daemon.exitCode !== null) throw new Error(`the daemon exited:\n${daemon.output}`);
const offer = spawnSync(process.execPath, [daemonBin, "pair", "--home", vpdHome, "--no-wait", "--json"], {
  env: demoEnv,
  encoding: "utf8",
});
const pairLink = /"link"\s*:\s*"([^"]+)"/.exec(offer.stdout)?.[1];
if (!pairLink) throw new Error(`pair: ${offer.stdout}${offer.stderr}`);
const { daemon: paired } = await vc.daemons.pair(pairLink);

// ---- a real PTY session: zsh, the project's tests -------------------------------------------------------------
const pty = await vc.sessions.start(paired.daemon_id, {
  runner: "command",
  cwd: shop,
  command: zsh,
  args: ["-i"],
  terminal: true,
  name: "shop: run the tests",
  idempotency_key: randomUUID(),
});
const type = async (text) => {
  await vc.sessions.input(paired.daemon_id, pty.id, { text }, randomUUID());
  await new Promise((r) => setTimeout(r, 700));
};
await new Promise((r) => setTimeout(r, 1200));
await type("ls src test\r");
await type("node --test\r");
await new Promise((r) => setTimeout(r, 1500));

// ---- the HITL gate: a refund over $50 waits for a person -------------------------------------------------------
const gatePort = await freePort();
const added = cli(
  "sources",
  "add",
  "hitl",
  "--name",
  "payments",
  "--reply-url",
  `http://127.0.0.1:${gatePort}/hitl/console`,
  "--json",
);
if (added.status !== 0) throw new Error(`sources add hitl: ${added.stderr}`);
const policy = path.join(DEMO, "refunds.yaml");
fs.writeFileSync(
  policy,
  `approvers:
  finance: { channel: console, members: ["console:local"] }
secrets:
  issue_refund: ["$.args.card"]
rules:
  small-refunds: { allow: issue_refund }
  large-refunds:
    ask: issue_refund
    when: { args: { amount: { gt: 50 } } }
    approver: finance
    reason: Refunds over $50 need a human
`,
);
own(
  "uv",
  [
    "run",
    "--quiet",
    "--project",
    path.join(root, "examples", "python"),
    "python",
    path.join(import.meta.dirname, "capture-gate.py"),
    JSON.parse(added.stdout).console_url,
    String(gatePort),
    policy,
  ],
  { cwd: DEMO },
);
const refund = await waitFor(
  "the refund approval in Console",
  async () => (await vc.inbox.query({ status: "pending" })).items.find((i) => i.action.tool_name === "issue_refund"),
  60_000,
);

// ---- screenshots ------------------------------------------------------------------------------------------------
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const optimize = (file) => {
  if (spawnSync("pngquant", ["--version"]).status !== 0) return;
  spawnSync("pngquant", ["--force", "--skip-if-larger", "--quality", "80-95", "--ext", ".png", file]);
};
async function shoot(name, viewport, scheme, go) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: scheme });
  await context.addInitScript((token) => localStorage.setItem("viewport.console.session", token), bearer);
  const page = await context.newPage();
  await go(page);
  await page.mouse.move(0, viewport.height - 1);
  await page.waitForTimeout(400);
  const file = path.join(out, `${name}-${scheme}.png`);
  await page.screenshot({ path: file });
  optimize(file);
  await context.close();
  console.log(`wrote ${path.relative(root, file)}`);
}
const wide = { width: 1440, height: 900 };
for (const scheme of ["light", "dark"]) {
  await shoot("console-inbox", wide, scheme, async (page) => {
    await page.goto(`${base}/inbox/${encodeURIComponent(refund.key)}`);
    await page.getByTestId("inbox-detail").getByText("Refunds over $50 need a human").waitFor();
  });
  await shoot("console-session", wide, scheme, async (page) => {
    await page.goto(`${base}/sessions/${paired.daemon_id}/${pty.id}?view=terminal`);
    await page.getByTestId("terminal").getByText("pass 4").waitFor();
  });
  // The case's timeline: the tool calls, the world changes they made and the invariant that failed, in one view.
  await shoot("console-eval-case", wide, scheme, async (page) => {
    await page.goto(`${base}/evals`);
    await page.getByText("support-agent").first().click();
    const embed = page.getByTestId("evals-embed");
    await embed.getByText("failed").first().click();
    await embed.getByText("refund-twice").first().click();
    await embed.getByText("one refund per order").first().waitFor();
  });
  // For Viewport HITL's README: the approval card a person answers, at a fixed viewport.
  await shoot("console-approval-card", { width: 1280, height: 800 }, scheme, async (page) => {
    await page.goto(`${base}/inbox/${encodeURIComponent(refund.key)}`);
    const detail = page.getByTestId("inbox-detail");
    await detail.getByText("Refunds over $50 need a human").waitFor();
    await detail.getByRole("button", { name: /Approve/ }).waitFor();
    await detail.getByRole("button", { name: /Deny/ }).waitFor();
  });
}
await browser.close();
clearTimeout(deadline);
cleanup();
console.log("capture-visuals: done");
process.exit(0);
