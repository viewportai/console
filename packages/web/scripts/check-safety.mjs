// DESIGN 11 row 2, belt and braces next to biome's noDangerouslySetInnerHtml: no HTML sinks and no string
// evaluation anywhere in the web UI's source. Agent output only ever renders as React text.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const SINKS = [
  /dangerouslySetInnerHTML/,
  /\.innerHTML\s*=/,
  /\.outerHTML\s*=/,
  /insertAdjacentHTML/,
  /document\.write/,
  /\beval\s*\(/,
  /new\s+Function\s*\(/,
  /createContextualFragment/,
];
const bad = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      fs.readFileSync(p, "utf8")
        .split("\n")
        .forEach((line, i) => {
          for (const re of SINKS) if (re.test(line)) bad.push(`${path.relative(root, p)}:${i + 1}: ${line.trim()}`);
        });
    }
  }
};
walk(root);
if (bad.length) {
  console.error(`check-safety: HTML sinks or string evaluation in the web UI:\n${bad.join("\n")}`);
  process.exit(1);
}
console.log("check-safety: no HTML sinks or string evaluation in packages/web/src");
