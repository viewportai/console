// `make examples`: run every examples/ts/<name>/main.ts with plain node (type stripping), then every
// examples/python/<name>/main.py with uv (the examples/python project, which resolves the sibling hitl and core
// checkouts from source), linted with ruff first. No API keys. Each example asserts its own outcome; any non-zero
// exit fails the run. Requires packages/console/dist (make build or tsup) and uv for the Python ones.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { finishDaemonHomes, isolateDaemonHomes, leakMessage } from "./daemon-homes.mjs";

const root = join(import.meta.dirname, "..");
const dir = join(root, "examples", "ts");
if (!existsSync(join(root, "packages", "console", "dist", "index.js"))) {
  console.log("FAIL packages/console/dist is missing: run `make build` (or tsup in packages/console) first");
  process.exit(1);
}
const env = { ...process.env };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET/i.test(key)) delete env[key];
for (const key of Object.keys(env)) if (key.startsWith("VIEWPORT_")) delete env[key];
// Daemons the examples start register their homes in a temp registry, never the owner's ~/.viewport/daemon-homes.
env.VIEWPORT_DAEMON_HOMES_DIR = isolateDaemonHomes();
// Node strips TypeScript types without a flag only from 22.18; Console's floor is 22.13, where the flag (22.6+)
// is needed. NODE_OPTIONS carries it to examples that start child processes of their own.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.log(
    `FAIL Node ${process.versions.node}: the examples need Node 22.13 or later (22.18 or later runs them without a flag)`,
  );
  process.exit(1);
}
if ((major === 22 && minor < 18) || (major === 23 && minor < 6)) {
  console.log(
    `Node ${process.versions.node}: running the TypeScript examples with --experimental-strip-types (22.18 or later needs no flag)`,
  );
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --experimental-strip-types`.trim();
}

const filter = (name) => !process.argv[2] || name.includes(process.argv[2]);
const list = (folder, main) =>
  existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(folder, e.name, main)))
        .map((e) => e.name)
        .filter(filter)
        .sort()
    : [];
const pyDir = join(root, "examples", "python");
const runs = [
  ...list(dir, "main.ts").map((name) => ({
    name: `ts/${name}`,
    command: process.execPath,
    args: ["--no-warnings", join(dir, name, "main.ts")],
    cwd: dir,
  })),
  ...list(pyDir, "main.py").map((name) => ({
    name: `python/${name}`,
    command: "uv",
    args: ["run", "--project", pyDir, "python", "main.py"],
    cwd: join(pyDir, name),
  })),
];
let failed = 0;
if (runs.some((r) => r.name.startsWith("python/"))) {
  const lint = spawnSync("uv", ["run", "--project", pyDir, "--with", "ruff", "ruff", "check", pyDir], {
    env,
    encoding: "utf8",
  });
  if (lint.error) {
    console.log("FAIL uv is not installed: the Python examples need it (https://docs.astral.sh/uv/)");
    process.exit(1);
  }
  if (lint.status !== 0) {
    failed++;
    console.log(`FAIL ruff on examples/python\n${lint.stdout}${lint.stderr}`);
  }
}
// README output blocks: a ```text block under `<!-- output: examples/<lang>/<name>/main.<ext> -->` must equal that
// example's stdout from this run, with per-run values (peer ids, digests) normalized.
const readme = readFileSync(join(root, "README.md"), "utf8");
const outputs = new Map();
for (const m of readme.matchAll(
  /<!-- output: examples\/(ts|python)\/([\w-]+)\/main\.(?:ts|py) -->\s*```text\n([\s\S]*?)```/g,
))
  outputs.set(`${m[1]}/${m[2]}`, m[3]);
const normalize = (text) =>
  text
    .replace(/vpp_[a-z0-9]{26}/g, "vpp_<id>")
    .replace(/sha256:[0-9a-f]{64}/g, "sha256:<digest>")
    .trim();
let checkedOutputs = 0;
let passed = 0;
for (const run of runs) {
  const started = Date.now();
  const result = spawnSync(run.command, run.args, { cwd: run.cwd, env, encoding: "utf8", timeout: 120_000 });
  const ms = Date.now() - started;
  const shown = outputs.get(run.name);
  if (result.status === 0 && shown !== undefined) {
    checkedOutputs++;
    if (normalize(shown) !== normalize(result.stdout)) {
      failed++;
      console.log(
        `FAIL ${run.name}: README's output block differs from this run\n--- README\n${shown}--- run\n${result.stdout}`,
      );
      continue;
    }
  }
  if (result.status === 0) {
    passed++;
    console.log(`pass ${run.name} (${ms} ms)`);
  } else {
    failed++;
    console.log(`FAIL ${run.name} (exit ${result.status ?? result.signal})\n${result.stdout}${result.stderr}`);
  }
}
const names = runs;
// Only on a full run: with a name filter, the other examples did not run.
for (const name of process.argv[2] ? [] : outputs.keys())
  if (!runs.some((r) => r.name === name)) {
    failed++;
    console.log(`FAIL README has an output block for ${name}, which is not an example that ran`);
  }
const leaked = finishDaemonHomes();
if (leaked.length > 0) {
  failed++;
  console.log(`FAIL ${leakMessage(leaked)}`);
}
console.log(`${passed} of ${names.length} examples passed, ${checkedOutputs} README outputs matched`);
process.exit(failed === 0 && names.length > 0 ? 0 : 1);
