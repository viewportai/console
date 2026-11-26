// The web UI bundles @viewportai/evals-viewer from its dist (linked by path until it is published). A dist older
// than the viewer's source means Console would test and ship stale viewer code: fail, and say how to fix it.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
let root;
try {
  root = path.dirname(createRequire(path.join(web, "package.json")).resolve("@viewportai/evals-viewer/package.json"));
} catch {
  console.error("check-viewer: @viewportai/evals-viewer is not installed (run make setup; the viewer checkout lives at ../evals-viewer/viewer)");
  process.exit(1);
}
const dist = path.join(root, "dist", "index.js");
if (!fs.existsSync(dist)) {
  console.error(`check-viewer: ${dist} is missing; build the viewer first (pnpm --dir ${root} run build)`);
  process.exit(1);
}
const newest = (dir) => {
  let latest = { at: 0, file: "" };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    const found = entry.isDirectory() ? newest(p) : { at: fs.statSync(p).mtimeMs, file: p };
    if (found.at > latest.at) latest = found;
  }
  return latest;
};
const src = newest(path.join(root, "src"));
const built = fs.statSync(dist).mtimeMs;
if (src.at > built) {
  console.error(
    `check-viewer: the evals viewer's dist is older than its source (${path.relative(root, src.file)} changed after the last build); rebuild it: pnpm --dir ${root} run build`,
  );
  process.exit(1);
}
console.log("check-viewer: the evals viewer's dist is current");
