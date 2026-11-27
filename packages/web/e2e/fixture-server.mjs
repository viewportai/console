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
const { Gate, memory } = await load("@viewportai/hitl");
const { webhook } = await load("@viewportai/hitl/webhook");
const { emit } = await load("@viewportai/core");
const { durableTrace, jsonl } = await load("@viewportai/core/store");

const PORT = Number(process.env.CONSOLE_PORT ?? 7391);
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? PORT + 1);
const GATE_PORT = Number(process.env.GATE_PORT ?? PORT + 2);
const webRoot = path.resolve(consoleDir, "dist/web");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-web-e2e-"));
const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
// Exactly this run's temp dir goes, however the process ends.
process.on("exit", cleanup);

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
const laptop = await pairDaemon("laptop", [runners.write(), writer], { isolation: "home" });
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
}
await seed();

// ---- control server --------------------------------------------------------------------------------------------
const pending = new Map();
const control = createServer(async (req, res) => {
  const send = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url, "http://control");
    if (url.pathname === "/link") return send(200, { url: await app.signInLink() });
    if (url.pathname === "/state")
      return send(200, { daemons: { build_box: buildBox.daemon_id, laptop: laptop.daemon_id }, gate: added.source.id });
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
