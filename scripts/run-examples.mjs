// `make examples`: run every examples/ts/<name>/main.ts with plain node (type stripping), no API keys. Each example
// asserts its own outcome; any non-zero exit fails the run. Requires packages/console/dist (make build or tsup).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dir = join(root, "examples", "ts");
if (!existsSync(join(root, "packages", "console", "dist", "index.js"))) {
  console.log("FAIL packages/console/dist is missing: run `make build` (or tsup in packages/console) first");
  process.exit(1);
}
const env = { ...process.env };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET/i.test(key)) delete env[key];
for (const key of Object.keys(env)) if (key.startsWith("VIEWPORT_")) delete env[key];
// Node strips TypeScript types without a flag only from 22.18; Console's floor is 22.13, where the flag (22.6+)
// is needed. NODE_OPTIONS carries it to examples that start child processes of their own.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major === 22 && minor < 18) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --experimental-strip-types`.trim();

const names = readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "main.ts")))
  .map((e) => e.name)
  .filter((name) => !process.argv[2] || name.includes(process.argv[2]))
  .sort();
let failed = 0;
for (const name of names) {
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--no-warnings", join(dir, name, "main.ts")], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  const ms = Date.now() - started;
  if (result.status === 0) console.log(`pass ${name} (${ms} ms)`);
  else {
    failed++;
    console.log(`FAIL ${name} (exit ${result.status ?? result.signal})\n${result.stdout}${result.stderr}`);
  }
}
console.log(`${names.length - failed} of ${names.length} examples passed`);
process.exit(failed === 0 && names.length > 0 ? 0 : 1);
