// The module.register side of record-loads.mjs: every file: URL an ES module load asks for.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

let out;
export function initialize(data) {
  out = data.out;
}
export async function load(url, context, next) {
  if (out && url.startsWith("file:")) fs.appendFileSync(out, `${fileURLToPath(url)}\n`);
  return next(url, context);
}
