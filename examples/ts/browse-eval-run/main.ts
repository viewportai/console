// Browse an Evals results directory through Console (DESIGN 7): register the directory as a source, then read the
// run index, a failing case's invariant results and its world diff as the static files Console serves read-only.
// Keyless: a results directory written by Viewport Evals, copied so the example never changes the original.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsole } from "@viewportai/console";
import { connect } from "@viewportai/console/client";

const sample = path.join(import.meta.dirname, "results");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-evals-"));
fs.cpSync(sample, dir, { recursive: true });
const app = await createConsole({ home: false });

try {
  // #region register
  const { source } = await app.sources.add({ kind: "evals", dir, name: "support-agent" });
  // #endregion
  const listening = await app.listen({ port: 0 });
  const { token } = await app.tokens.create("reader", ["read"]);

  // #region browse
  const vc = await connect({ url: listening.url, token });
  const json = async (file: string) => (await vc.sources.file(source.id, file)).json();
  const runs = (await json("index.json")) as { items: { id: string; index: string; status: string }[] };
  const run = runs.items.find((r) => r.status === "failed")!;
  const cases = (await json(run.index)) as { items: { id: string; status: string; dir: string; attempts: string }[] };
  const failing = cases.items.find((c) => c.status === "fail")!;
  const invariants = (await json(`${run.id}/${failing.dir}/attempt-1.invariants.json`)) as {
    results: { name: string; passed: boolean; message: string }[];
  };
  const world = (await json(`${run.id}/${failing.dir}/attempt-1.world.json`)) as {
    worlds: Record<string, { changes: { op: string; path: string }[] }>;
  };
  console.log(`Run ${run.id}: ${run.status}; failing case ${failing.id}`);
  for (const r of invariants.results) console.log(`  invariant ${r.passed ? "pass" : "FAIL"} ${r.name}: ${r.message}`);
  for (const [name, w] of Object.entries(world.worlds))
    for (const c of w.changes) console.log(`  world ${name}: ${c.op} ${c.path}`);
  // #endregion

  // #region safety
  // Only the layout's .json and .jsonl files are served, with nosniff, never HTML, never outside the directory.
  const refused = await vc.sources.file(source.id, "../../etc/passwd.json");
  console.log("Outside the directory:", refused.status);
  // #endregion
  assert.equal(failing.id, "refund-twice");
  assert.ok(invariants.results.some((r) => r.name === "one refund per order" && !r.passed));
  assert.equal(world.worlds.shop?.changes.length, 2);
  assert.equal(refused.status, 404);
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
