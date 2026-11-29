// Preload (`node --import`) that records every file Node loads into the file named by VPC_RECORD_LOADS: ES modules
// through a module.register load hook, CommonJS through Module._resolveFilename (require() in CommonJS skips ESM
// hooks on some Node versions). Used by runtime-roots.test.ts to prove every file Console runs sits in a protected
// folder.
import fs from "node:fs";
import { createRequire, register } from "node:module";
import path from "node:path";

const out = process.env.VPC_RECORD_LOADS;
if (out) {
  register("./record-loads-hooks.mjs", import.meta.url, { data: { out } });
  const Module = createRequire(import.meta.url)("node:module");
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (...args) {
    const file = resolve.apply(this, args);
    if (typeof file === "string" && path.isAbsolute(file)) fs.appendFileSync(out, `${file}\n`);
    return file;
  };
}
