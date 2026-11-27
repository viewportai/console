// Build the web UI into `<target>` without a running Console ever seeing a half-written or missing directory:
// Vite writes into a sibling temp dir, which then replaces the target by rename. Only the exact paths this run
// creates are removed. Usage: node scripts/build.mjs [target] (default packages/console/dist/web).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.resolve(process.argv[2] ?? path.join(web, "..", "console", "dist", "web"));
const tmp = `${target}.tmp-${process.pid}`;
const old = `${target}.old-${process.pid}`;

fs.mkdirSync(path.dirname(target), { recursive: true });
try {
  await build({
    configFile: path.join(web, "vite.config.ts"),
    root: web,
    logLevel: "warn",
    build: { outDir: tmp, emptyOutDir: true },
  });
  if (!fs.existsSync(path.join(tmp, "index.html"))) throw new Error(`the build wrote no index.html into ${tmp}`);
  // Two renames: the target is missing only between them, for microseconds, never half-written.
  if (fs.existsSync(target)) fs.renameSync(target, old);
  fs.renameSync(tmp, target);
  fs.rmSync(old, { recursive: true, force: true });
  console.log(`web build: ${path.relative(process.cwd(), target) || target}`);
} catch (error) {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!fs.existsSync(target) && fs.existsSync(old)) fs.renameSync(old, target);
  throw error;
}
