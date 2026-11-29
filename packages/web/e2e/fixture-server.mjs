// The real built Console, served on loopback with keyless fixtures, for Playwright and the screenshot set:
// in-process daemons over the real Supervisor (fake runners, no model, no keys), a real HITL Gate on the plain
// webhook channel, an evals results directory, a trajectory store with a multi-episode run, and adversarial
// payloads in every field an agent controls. A small control server lets tests mint sign-in links and drive
// scenarios. Everything lives in a temp dir this process creates and removes.
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleDir = path.resolve(here, "../../console");
const requireFromConsole = createRequire(path.join(consoleDir, "package.json"));
const load = (id) => import(pathToFileURL(requireFromConsole.resolve(id)).href);

const { createConsole } = await import(pathToFileURL(path.join(consoleDir, "dist/index.js")).href);
const { inProcessDaemon, inProcessNetwork } = await import(
  pathToFileURL(path.join(consoleDir, "dist/testing/index.js")).href
);
const { systemClock } = await load("@viewportai/daemon");
const daemonTesting = await load("@viewportai/daemon/testing");
const { createTestSupervisor, fakeRunner, say, callTool, output, waitForInput, exit, modelCall, fail } = daemonTesting;
const { Gate, memory, ReceiptLog, fileReceipts } = await load("@viewportai/hitl");
const { webhook } = await load("@viewportai/hitl/webhook");
const { emit } = await load("@viewportai/core");
const { durableTrace, jsonl } = await load("@viewportai/core/store");

const PORT = Number(process.env.CONSOLE_PORT ?? 7391);
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? PORT + 1);
const GATE_PORT = Number(process.env.GATE_PORT ?? PORT + 2);
// The e2e build of the web UI (make e2e-web), never the dist/web a running Console serves.
const webRoot = path.resolve(process.env.E2E_WEB_ROOT ?? path.join(here, "..", ".e2e-web"));
if (!fs.existsSync(path.join(webRoot, "index.html"))) throw new Error(`No web build at ${webRoot}: run make e2e-web`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-web-e2e-"));
const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
// Exactly this run's temp dir goes, however the process ends.
process.on("exit", cleanup);

// The fixture's own log: every error it survives, and the reason it stopped. Playwright's checks read its tail when
// the server is gone, and CI uploads the directory on failure.
const LOG =
  process.env.E2E_FIXTURE_LOG ?? path.join(here, "..", "e2e-logs", `fixture-${process.env.CONSOLE_PORT ?? 7391}.log`);
fs.mkdirSync(path.dirname(LOG), { recursive: true });
const log = (what, error) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error ?? "");
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${what}${detail ? `\n${detail}` : ""}\n`);
};
log(`start pid ${process.pid}`);
// One failing request or stray rejection never takes the server down: it is logged and the fixture carries on.
process.on("uncaughtException", (error) => log("uncaught exception (kept running)", error));
process.on("unhandledRejection", (error) => log("unhandled rejection (kept running)", error));
process.on("exit", (code) => log(`exit ${code}`));

// ---- payloads ------------------------------------------------------------------------------------------------
const XSS = [
  `<img src=x onerror="window.__xss=1">`,
  `<script>window.__xss=1</script>`,
  `javascript:window.__xss=1`,
  `"><svg onload=window.__xss=1>`,
  `[click](javascript:window.__xss=1) ![img](http://127.0.0.1:1/beacon.png)`,
].join(" ");
const BIDI = "rm -rf ~/build ‮/sj.edoc_ppa‬ # tidy​";

const network = inProcessNetwork();
const app = await createConsole({
  home: false,
  network,
  webRoot,
  port: PORT,
  env: {},
  fetch: (input, init) => fetch(input, init),
});
await app.listen({ host: "127.0.0.1", port: PORT });

// ---- daemons --------------------------------------------------------------------------------------------------
const clock = systemClock;
const runners = {
  agent: () =>
    fakeRunner("claude-code", [
      say("The build fails on a missing type. Reading the config.", {
        partials: ["The build fails ", "on a missing type."],
      }),
      modelCall({ input_tokens: 8120, output_tokens: 412, cost_usd: 0.031 }, "claude-sonnet-4-5"),
      callTool("Read", { file_path: "tsconfig.json" }, { result: { lines: 42 } }),
      callTool("Bash", { command: "npm run build" }, { result: "built in 8.1s" }),
      say("All 42 tests pass. Publishing."),
      callTool("Bash", { command: "npm publish --access public" }, { approval: true, result: "+ @acme/api@2.4.1" }),
      say("Published @acme/api 2.4.1."),
      exit(0),
    ]),
  write: () =>
    fakeRunner("codex", [
      say("Updating the billing module."),
      callTool("Write", { file_path: "src/billing.ts", content: "export const rate = 0.2;\n" }, { approval: true }),
      exit(0),
    ]),
  shell: () =>
    fakeRunner("command", [
      output("\u001b[1m$ npm test\u001b[0m\r\n"),
      output("\r\n> api@2.4.0 test\r\n> vitest run\r\n\r\n"),
      output(" \u001b[32m✓\u001b[0m src/billing.test.ts \u001b[2m(12 tests)\u001b[0m 41ms\r\n"),
      output(" \u001b[32m✓\u001b[0m src/orders.test.ts \u001b[2m(30 tests)\u001b[0m 88ms\r\n\r\n"),
      output(
        " \u001b[1mTest Files\u001b[0m  \u001b[32m2 passed\u001b[0m (2)\r\n      \u001b[1mTests\u001b[0m  \u001b[32m42 passed\u001b[0m (42)\r\n",
      ),
      // Terminal queries: device attributes and a cursor position report. Replies must never become input.
      output("\u001b[c\u001b[6n\u001b]11;?\u0007"),
      output("\r\n$ "),
      waitForInput(),
      output("bye\r\n"),
      exit(0),
    ]),
  chat: () =>
    fakeRunner("gemini-cli", [
      say("Which environment should I deploy to?"),
      waitForInput(),
      say("Deploying to staging."),
      exit(0),
    ]),
  xss: () =>
    fakeRunner("agent-sdk", [
      say(`Here is a link ${XSS} and **bold** and \`code\``),
      callTool(`Bash${XSS.slice(0, 40)}`, { command: BIDI, note: XSS }, { result: XSS }),
      callTool("Bash", { command: BIDI, why: XSS }, { approval: true }),
      fail(`failed: ${XSS}`),
    ]),
  lint: () =>
    fakeRunner("npm-lint", [
      output("\u001b[1m$ npm run lint\u001b[0m\r\n"),
      output("Checked 142 files in 61ms. No fixes applied.\r\n"),
      say("Lint is clean."),
      exit(0),
    ]),
  failing: () =>
    fakeRunner("codex", [
      say("Running migrations."),
      callTool(
        "Bash",
        { command: "npm run migrate" },
        { error: { type: "Error", message: "relation users already exists" } },
      ),
      fail("migration failed"),
    ]),
};

async function pairDaemon(name, list, options = {}) {
  const { createIdentity } = daemonTesting;
  const supervisor = createTestSupervisor({
    runners: list,
    clock,
    identity: await createIdentity(),
    ...(options.supervisor ?? {}),
  });
  const daemon = inProcessDaemon(supervisor, {
    name,
    clock,
    childIsolation: options.isolation ?? "none",
    ...(options.daemon ?? {}),
  });
  await network.add(daemon);
  if (options.pair === false) return { daemon, supervisor };
  const { link } = await daemon.offer({ role: options.role ?? "controller" });
  const result = await app.daemons.pair(link);
  return { daemon, supervisor, daemon_id: result.daemon.daemon_id };
}

const buildBox = await pairDaemon("build-box", [
  runners.agent(),
  runners.shell(),
  runners.chat(),
  runners.xss(),
  runners.failing(),
  runners.lint(),
]);
// A runner whose approval names the file in its prompt, so each e2e test gets its own approval.
const writer = {
  name: "e2e-writer",
  probe: () => fakeRunner("e2e-writer", []).probe(),
  start: (spec, io) =>
    fakeRunner("e2e-writer", [
      callTool("Write", { file_path: spec.prompt ?? "x" }, { approval: true }),
      say("Done."),
      exit(0),
    ]).start({ ...spec, prompt: undefined }, io),
};
// A runner that asks to run Bash with exactly the args in its prompt (JSON): how a test puts a chosen payload in front
// of an approver.
const asker = {
  name: "e2e-bash",
  probe: () => fakeRunner("e2e-bash", []).probe(),
  start: (spec, io) =>
    fakeRunner("e2e-bash", [callTool("Bash", JSON.parse(spec.prompt ?? "{}"), { approval: true }), exit(0)]).start(
      { ...spec, prompt: undefined },
      io,
    ),
};
const laptop = await pairDaemon("laptop", [runners.write(), writer, asker], { isolation: "home" });
// A daemon with the real command runner (no fake shadows it): its sessions are real child processes with real
// terminal output, the way an operator's `viewport-daemon` runs them.
// Like a daemon an operator starts, it passes PATH to its children (`sh -c` from "Run through a shell" needs it).
const workstation = await pairDaemon("workstation", [], {
  supervisor: { baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
});
// A real project directory for the sessions' cwd: the daemon's child sandbox refuses system locations. It lives in
// this run's temp dir and goes away with it.
const projectDir = path.join(tmp, "api");
fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
fs.writeFileSync(path.join(projectDir, "package.json"), '{ "name": "api", "private": true }\n');
const start = (d, runner, opts = {}) => d.supervisor.start(runner, { cwd: projectDir, ...opts });

// Sessions the control server starts for tests. A daemon runs at most 16 sessions at once, and test sessions wait
// (for input or an approval), so the oldest ones are stopped once a daemon holds more than 8: repeated runs never
// hit the cap, and the seeded sessions are never touched.
const testSessions = new Map();
async function startForTest(d, runner, opts) {
  const list = testSessions.get(d) ?? [];
  testSessions.set(d, list);
  while (list.length >= 8) await d.supervisor.stop(list.shift(), 0).catch(() => {});
  const s = await start(d, runner, opts);
  list.push(s.id ?? s.info?.id);
  return s;
}

// ---- HITL gate (plain webhook channel) -----------------------------------------------------------------------
const added = await app.sources.add({
  kind: "hitl",
  name: "refunds",
  protocol: "webhook",
  reply_url: `http://127.0.0.1:${GATE_PORT}/hitl/console`,
});
const gate = new Gate({
  store: memory(),
  defaultChannel: "console",
  channels: [
    webhook({ name: "console", url: added.credentials.webhook.url, secret: added.credentials.webhook.secret }),
  ],
  policy: {
    approvers: { ops: { channel: "console" } },
    rules: { refunds: { ask: "issue_refund", approver: "ops", reason: "Refunds over $50 need finance" } },
  },
});
const gateHandler = gate.webhooks({ basePath: "/hitl" });
const gateServer = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const response = await gateHandler(
      new Request(`http://127.0.0.1:${GATE_PORT}${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    log(`gate request failed: ${req.method} ${req.url}`, error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
await new Promise((r) => gateServer.listen(GATE_PORT, "127.0.0.1", r));
const issueRefund = gate.tool({
  name: "issue_refund",
  input_schema: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" } } },
  execute: async ({ amount }) => `refunded ${amount}`,
});

// ---- evals results, trajectories, receipts --------------------------------------------------------------------
const evalsFixtures = path.join(here, "fixtures", "evals");
if (fs.existsSync(evalsFixtures)) {
  const dir = path.join(tmp, "evals");
  fs.cpSync(evalsFixtures, dir, { recursive: true });
  await app.sources.add({ kind: "evals", name: "support-agent", dir });
}

const runsDir = path.join(tmp, "runs");
fs.mkdirSync(runsDir);
{
  const store = jsonl(runsDir);
  let t = Date.parse("2026-11-23T14:02:07Z");
  const runClock = { now: () => t, sleep: async () => {}, advance: (ms) => (t += ms) };
  const base = { store, trajectoryId: "run_01JDQ7K2", tenant: "acme", clock: runClock };
  await durableTrace(
    async () => {
      emit({ type: "message", role: "user", content: "My order A-1001 arrived damaged. I want a refund." });
      runClock.advance(800);
      emit({
        type: "tool_call",
        tool_name: "lookup_order",
        args: { order_id: "A-1001" },
        result: { status: "delivered", total: 42.5 },
      });
      runClock.advance(400);
      emit({ type: "suspend", wait_id: "apr_01JDQ7K9", wait_for: "approval", reason: "refunds-over-25 says ask" });
    },
    {
      ...base,
      episodeId: "ep_1",
      input: "refund A-1001",
      attributes: { "host.name": "worker-3", "process.pid": 4120 },
    },
  );
  // Two days pass between the episodes, waiting for the approval.
  runClock.advance(2 * 86_400_000 + 4 * 3_600_000);
  await durableTrace(
    async () => {
      emit({ type: "resume", wait_id: "apr_01JDQ7K9" });
      runClock.advance(300);
      emit({
        type: "tool_call",
        tool_name: "issue_refund",
        args: { order_id: "A-1001", amount: 42.5 },
        result: { refund_id: "R-1001" },
      });
      runClock.advance(200);
      emit({ type: "message", role: "assistant", content: "Refund R-1001 issued for $42.50." });
    },
    { ...base, episodeId: "ep_2", attributes: { "host.name": "worker-7", "process.pid": 9921 } },
  );
}
await app.sources.add({ kind: "trajectories", name: "support-prod", dir: runsDir });

// ---- scenario --------------------------------------------------------------------------------------------------
async function seed() {
  await start(buildBox, "claude-code", { name: "fix the build", tenant: "acme" });
  await start(buildBox, "command", { name: "npm test", terminal: true, tenant: "acme" });
  await start(buildBox, "gemini-cli", { name: "deploy", tenant: "globex" });
  await start(laptop, "codex", { name: "billing rate", tenant: "acme" });
  void issueRefund({ order_id: "A-1002", amount: 900 }).catch(() => {});
  // Finished sessions: one exited cleanly, one failed, one stopped by its operator.
  await start(buildBox, "npm-lint", { name: "lint", tenant: "acme" });
  await start(buildBox, "codex", { name: "migrate", tenant: "acme" });
  const staging = await start(buildBox, "gemini-cli", { name: "staging check", tenant: "acme" });
  await buildBox.supervisor.stop(staging.id ?? staging.info?.id, 0).catch(() => {});
  // A real process: colored output over several writes, then exit 0.
  const script = [
    "const w = (s) => process.stdout.write(s);",
    "w('\\x1b[1m$ node check.js\\x1b[0m\\n');",
    "for (let i = 1; i <= 5; i++) w('step ' + i + ' of 5 \\x1b[32mok\\x1b[0m\\n');",
    "w('all checks passed\\n');",
  ].join(" ");
  await start(workstation, "command", {
    name: "real command",
    command: process.execPath,
    args: ["-e", script],
    terminal: false,
    tenant: "acme",
  });
}
await seed();

// A HITL receipt chain in a file (the kind a gate writes), with two tenants' entries.
{
  const file = path.join(tmp, "refunds.receipts.jsonl");
  let n = 0;
  const log = new ReceiptLog(
    fileReceipts(file),
    () => `rcp_${++n}`,
    () => new Date().toISOString(),
  );
  const action = { tool: "issue_refund", args_digest: "sha256:5f1c0a" };
  await log.append({ kind: "decision", approval_id: "apr_f1", action, effect: "ask", rules: ["refunds-over-25"] });
  await log.append({ kind: "approval_requested", approval_id: "apr_f1", action, by: "agent:support" });
  await log.append({ kind: "approval_response", approval_id: "apr_f1", action, answer: "approve", by: "slack:U01ABC" });
  await log.append({ kind: "approval_decided", approval_id: "apr_f1", status: "approved", by: "slack:U01ABC" });
  await log.append({ kind: "executed", approval_id: "apr_f1", action, ok: true });
  await app.sources.add({ kind: "receipts", name: "refunds-gate", path: file });
}

// ---- control server --------------------------------------------------------------------------------------------
const pending = new Map();
const control = createServer(async (req, res) => {
  const send = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url, "http://control");
    if (url.pathname === "/health") return send(200, { ok: true, pid: process.pid });
    if (url.pathname === "/link") return send(200, { url: await app.signInLink() });
    if (url.pathname === "/state")
      return send(200, {
        daemons: { build_box: buildBox.daemon_id, laptop: laptop.daemon_id, workstation: workstation.daemon_id },
        gate: added.source.id,
        project_dir: projectDir,
        evals_dir: path.join(tmp, "evals"),
      });
    if (url.pathname === "/xss") {
      const s = await startForTest(buildBox, "agent-sdk", { name: `xss ${XSS}`, tenant: "acme" });
      return send(200, { session_id: s.id ?? s.info?.id });
    }
    if (url.pathname === "/offer") {
      // An unpaired daemon whose link the browser pairs through /pair. `confirm=1` holds hello for 2.5 s.
      const confirm = url.searchParams.get("confirm") === "1";
      const fresh = await pairDaemon(url.searchParams.get("name") ?? "ci-runner", [runners.write()], {
        pair: false,
        daemon: confirm ? { confirm: () => new Promise((r) => setTimeout(() => r(true), 2500)) } : {},
      });
      const { link } = await fresh.daemon.offer({ role: "controller" });
      pending.set(link, fresh);
      return send(200, { link, fragment: link.split("#")[1] });
    }
    if (url.pathname === "/reoffer") {
      // A daemon already paired as controller that offers a viewer link: pairing it again replaces, with a lower role.
      const paired = await pairDaemon(url.searchParams.get("name") ?? "re-pair", [runners.write()]);
      const { link } = await paired.daemon.offer({ role: "viewer" });
      return send(200, { link, fragment: link.split("#")[1] });
    }
    if (url.pathname === "/ask") {
      // A daemon approval for Bash with the given args (JSON in ?args=).
      const s = await startForTest(laptop, "e2e-bash", {
        name: url.searchParams.get("name") ?? "ask",
        prompt: url.searchParams.get("args") ?? "{}",
        tenant: "acme",
      });
      return send(200, { session_id: s.id ?? s.info?.id });
    }
    if (url.pathname === "/agent") {
      // A fresh approval on the laptop daemon, with a unique path the test can find.
      const file = url.searchParams.get("file") ?? `src/e2e-${Date.now()}.ts`;
      const s = await startForTest(laptop, "e2e-writer", {
        name: `write ${file}`,
        prompt: file,
        tenant: url.searchParams.get("tenant") ?? "acme",
      });
      return send(200, { session_id: s.id ?? s.info?.id, file });
    }
    if (url.pathname === "/pipe") {
      // A real program reading lines on stdin with no terminal: what a pipe session looks like.
      const script =
        "process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => process.stdout.write('got: ' + d));";
      const s = await startForTest(workstation, "command", {
        name: url.searchParams.get("name") ?? "pipe",
        command: process.execPath,
        args: ["-e", script],
        terminal: false,
        tenant: "acme",
      });
      return send(200, { session_id: s.id ?? s.info?.id, daemon_id: workstation.daemon_id });
    }
    if (url.pathname === "/chat") {
      // A session that waits for the operator's message, then answers and exits.
      const s = await startForTest(buildBox, "gemini-cli", {
        name: url.searchParams.get("name") ?? "chat",
        tenant: "acme",
      });
      return send(200, { session_id: s.id ?? s.info?.id, daemon_id: buildBox.daemon_id });
    }
    if (url.pathname === "/shell") {
      const s = await startForTest(buildBox, "command", {
        name: url.searchParams.get("name") ?? "shell",
        terminal: true,
        tenant: "acme",
      });
      return send(200, { session_id: s.id ?? s.info?.id, daemon_id: buildBox.daemon_id });
    }
    if (url.pathname === "/token") {
      const scopes = (url.searchParams.get("scopes") ?? "read").split(",");
      const name = `e2e-${scopes.join("-")}-${Date.now()}`;
      const { token } = await app.tokens.create(name, scopes, null);
      return send(200, { token });
    }
    if (url.pathname === "/refund") {
      void issueRefund({
        order_id: url.searchParams.get("order") ?? "A-1003",
        amount: Number(url.searchParams.get("amount") ?? 120),
      }).catch(() => {});
      return send(200, {});
    }
    return send(404, {});
  } catch (error) {
    log(`control request failed: ${req.url}`, error);
    return send(500, { error: String(error?.stack ?? error) });
  }
});
await new Promise((r) => control.listen(CONTROL_PORT, "127.0.0.1", r));

process.stdout.write(`fixture console http://127.0.0.1:${PORT} control http://127.0.0.1:${CONTROL_PORT}\n`);

const shutdown = async () => {
  control.close();
  gateServer.close();
  await app.close().catch(() => {});
  cleanup();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
