// Browse a durable run (DESIGN 5.5): one logical run executed as two episodes in two processes, recorded with
// core's durableTrace to a JSONL trajectory store, suspended on an approval between them. Console reads it back
// stitched: both episodes, no duplicate events, the wait as one gap. Keyless: the run is scripted events.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit } from "@viewportai/core";
import { durableTrace, jsonl } from "@viewportai/core/store";

// #region episode
/** One execution of the workflow body. The same code runs in each process; core seeds ids per episode. */
async function episode(store: string, episodeId: string): Promise<void> {
  await durableTrace(
    async () => {
      if (episodeId === "ep_1") {
        emit({
          type: "tool_call",
          tool_name: "lookup_order",
          args: { order_id: "A-1002" },
          result: { total: 900 },
        } as never);
        emit({
          type: "suspend",
          wait_id: "apr_refund_A-1002",
          wait_for: "approval",
          reason: "Refunds need a human",
        } as never);
      } else {
        emit({ type: "resume", wait_id: "apr_refund_A-1002", reason: "approved by console:dana" } as never);
        emit({
          type: "tool_call",
          tool_name: "issue_refund",
          args: { order_id: "A-1002", amount: 900 },
          result: "R-1002",
        } as never);
      }
    },
    { store: jsonl(store), trajectoryId: "run_refund_A-1002", episodeId, tenant: "acme" },
  );
}
// #endregion

if (process.env.EPISODE) {
  // A worker process: record one episode and exit.
  await episode(process.env.STORE!, process.env.EPISODE);
} else {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-runs-"));
  try {
    // #region processes
    // Two separate processes, as a durable runtime would run a suspend and its resume days apart.
    for (const ep of ["ep_1", "ep_2"])
      execFileSync(process.execPath, ["--no-warnings", import.meta.filename], {
        env: { ...process.env, STORE: store, EPISODE: ep },
      });
    // #endregion

    const { createConsole } = await import("@viewportai/console");
    const { connect } = await import("@viewportai/console/client");
    const app = await createConsole({ home: false });
    try {
      // #region browse
      const { source } = await app.sources.add({ kind: "trajectories", dir: store, name: "refunds" });
      const listening = await app.listen({ port: 0 });
      const { token } = await app.tokens.create("reader", ["read"], ["acme"]); // a reader scoped to tenant acme
      const vc = await connect({ url: listening.url, token });
      const [summary] = await vc.runs.list({ source_id: source.id });
      const run = await vc.runs.get(source.id, "run_refund_A-1002");
      console.log(`Run ${summary?.trajectory_id}: ${run.status}, ${run.episodes} episodes`);
      for (const e of run.trajectory.events)
        console.log(`  ${e.episode_id}  ${e.type}${"tool_name" in e ? ` ${e.tool_name}` : ""}`);
      // #endregion
      assert.equal(run.episodes, 2);
      assert.equal(run.status, "completed");
      assert.deepEqual(
        run.trajectory.events.map((e) => e.type),
        ["tool_call", "suspend", "resume", "tool_call"],
      );
      assert.deepEqual([...new Set(run.trajectory.events.map((e) => e.episode_id))], ["ep_1", "ep_2"]);
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
  }
}
