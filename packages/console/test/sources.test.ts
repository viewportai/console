import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileReceipts, ReceiptLog } from "@viewportai/hitl";
import { afterEach, describe, expect, it } from "vitest";
import { readConfigFile, resolveConfig } from "../src/config/config.js";
import { validateReplyUrl } from "../src/sources/registry.js";
import { createTestConsole } from "../src/testing/index.js";
import { jsonlTrajectories } from "../src/trajectories/store.js";

const made: string[] = [];
function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.homedir(), ".viewport-console-src-"));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function resultsDir(): { dir: string; outside: string } {
  const root = scratch();
  const dir = path.join(root, "runs");
  fs.mkdirSync(path.join(dir, "evr_1", "cases", "c1"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "index.json"),
    JSON.stringify({ $schema: "evals/index/v1", runs: [{ id: "evr_1" }] }),
  );
  fs.writeFileSync(
    path.join(dir, "evr_1", "cases", "c1", "attempt-1.trajectory.jsonl"),
    '{"id":"trj_1"}\n{"type":"message"}\n',
  );
  fs.writeFileSync(path.join(dir, ".secret.json"), "{}");
  fs.writeFileSync(path.join(dir, "evil.html"), "<script>alert(1)</script>");
  const outside = path.join(root, "outside.json");
  fs.writeFileSync(outside, '{"leak":true}');
  fs.symlinkSync(outside, path.join(dir, "escape.json"));
  fs.symlinkSync(path.join(dir, "index.json"), path.join(dir, "inside.json"));
  return { dir, outside };
}

describe("evals results serving (DESIGN 7.2)", () => {
  it("serves only allowlisted files inside the dir, never HTML, dotfiles or symlink escapes, with Range", async () => {
    await using tc = await createTestConsole();
    const { dir } = resultsDir();
    const admin = await tc.as("ada", "admin");
    const { source } = await admin.sources.add({ kind: "evals", dir });
    const again = await admin.sources.add({ kind: "evals", dir });
    expect(again.source.id).toBe(source.id);
    const ok = await admin.sources.file(source.id, "index.json");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/json");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    const jsonl = await admin.sources.file(source.id, "evr_1/cases/c1/attempt-1.trajectory.jsonl", {
      range: "bytes=15-",
    });
    expect(jsonl.status).toBe(206);
    expect(jsonl.headers.get("content-type")).toBe("application/x-ndjson");
    expect(await jsonl.text()).toBe('{"type":"message"}\n');
    expect(
      (await admin.sources.file(source.id, "evr_1/cases/c1/attempt-1.trajectory.jsonl", { range: "bytes=-5" })).status,
    ).toBe(206);
    expect((await admin.sources.file(source.id, "index.json", { range: "bytes=9999-" })).status).toBe(416);
    expect((await admin.sources.file(source.id, "index.json", { range: "lines=1" })).status).toBe(416);
    expect((await admin.sources.file(source.id, "inside.json")).status).toBe(200);
    for (const bad of [
      ".secret.json",
      "evil.html",
      "escape.json",
      "../outside.json",
      "evr_1/../../outside.json",
      "missing.json",
      "evr_1",
    ]) {
      const r = await admin.sources.file(source.id, bad);
      expect(r.status, bad).toBe(404);
    }
    const encoded = await tc.fetch(`/api/v1/sources/${source.id}/files/%2e%2e/outside.json`, {
      headers: {
        authorization: `Bearer ${(await tc.app.services.auth.createToken("r", ["read"], { createdBy: "t" })).token}`,
      },
    });
    expect(encoded.status).toBe(404);
  });
});

describe("receipt chains (DESIGN 8)", () => {
  it("lists, filters and verifies an external JSONL chain, finds a tampered byte, and checks a pinned anchor", async () => {
    await using tc = await createTestConsole();
    const root = scratch();
    const file = path.join(root, "receipts.jsonl");
    let n = 0;
    const log = new ReceiptLog(
      fileReceipts(file),
      () => `rcp_${++n}`,
      () => "2026-01-01T00:00:00.000Z",
    );
    const first = await log.append({ kind: "checkpoint", by: "ops" });
    await log.append({ kind: "approval_requested", approval_id: "apr_1", tenant: "acme", by: "agent" });
    await log.append({
      kind: "approval_decided",
      approval_id: "apr_1",
      tenant: "acme",
      status: "approved",
      by: "slack:U1",
    });
    await log.append({
      kind: "approval_decided",
      approval_id: "apr_2",
      tenant: "globex",
      status: "denied",
      by: "slack:U2",
    });
    const admin = await tc.as("ada", "admin");
    const { source } = await admin.sources.add({ kind: "receipts", path: file, anchor: first.entry_digest });
    const all = await admin.sources.receipts(source.id);
    expect(all).toHaveLength(4);
    expect(await admin.sources.receipts(source.id, { approval_id: "apr_1", kind: "approval_decided" })).toHaveLength(1);
    expect(await admin.sources.receipts(source.id, { tenant: "acme", after_seq: 1 })).toHaveLength(1);
    const verify = await admin.sources.verify(source.id);
    expect(verify).toMatchObject({ ok: true, count: 1, anchor_checked: true });
    expect(verify.chains.map((c: { chain: string | null; count: number }) => [c.chain, c.count])).toEqual([
      [null, 1],
      ["acme", 2],
      ["globex", 1],
    ]);
    expect(verify.command).toContain("viewport-hitl receipts verify");
    const acme = await tc.as("acme-ops", "viewer", { tenants: ["acme"] });
    expect((await acme.sources.receipts(source.id)).map((r) => r.tenant)).toEqual(["acme", "acme"]);
    const acmeFile = path.join(root, "receipts.tenants", "acme.jsonl");
    const lines = fs.readFileSync(acmeFile, "utf8").split("\n");
    lines[1] = lines[1]!.replace("slack:U1", "slack:U9");
    fs.writeFileSync(acmeFile, lines.join("\n"));
    const broken = await admin.sources.verify(source.id);
    expect(broken.ok).toBe(false);
    expect(broken.error?.seq).toBe(2);
    expect((await acme.sources.verify(source.id)).chains.map((c: { chain: string | null }) => c.chain)).toEqual([
      "acme",
    ]);
    await expect(admin.sources.add({ kind: "receipts", store: "postgres://x" })).rejects.toMatchObject({
      code: "console.not_implemented",
    });
    await expect(admin.sources.add({ kind: "receipts", path: file, anchor: "nope" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
  });

  it("Console's own chain verifies, anchors and refuses non-canonical entries", async () => {
    await using tc = await createTestConsole();
    const chain = tc.app.services.chain;
    expect(await chain.anchor()).toBeNull();
    await chain.append("op-1", { kind: "operator_action", action: "pair", by: "console:test" });
    const again = await chain.append("op-1", { kind: "operator_action", action: "pair", by: "console:test" });
    expect(again.seq).toBe(1);
    await expect(chain.append("op-2", { kind: "operator_action", action: "x", by: "\ud800" })).rejects.toThrow(
      /lone surrogate/,
    );
    await expect(chain.append("op-3", { kind: "operator_action", action: "x", amount: 1.5 } as never)).rejects.toThrow(
      /integer/,
    );
    const target = path.join(scratch(), "anchors.jsonl");
    const anchor = await chain.anchorTo(target);
    expect(fs.readFileSync(target, "utf8")).toContain(anchor!.digest);
    expect((await chain.verify(anchor!.digest)).ok).toBe(true);
    const admin = await tc.as("ada", "admin");
    expect((await admin.receipts.anchor())?.seq).toBe(1);
  });
});

describe("trajectory stores (DESIGN 5.5)", () => {
  it("stitches two episodes from two processes, dedupes a replayed step, collapses the suspend gap", async () => {
    const dir = scratch();
    const write = (name: string, lines: unknown[]) =>
      fs.writeFileSync(path.join(dir, name), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    write("a.trajectory.jsonl", [
      {
        id: "trj_seg1",
        started_at: "2026-01-01T00:00:00.000Z",
        tenant: "acme",
        attributes: { trajectory_id: "run_1", episode_id: "ep1", host: "w1" },
      },
      { type: "tool_call", id: "evt_1", started_at: "2026-01-01T00:00:01.000Z", tool_name: "lookup" },
      {
        type: "suspend",
        id: "evt_2",
        started_at: "2026-01-01T00:00:02.000Z",
        approval_id: "apr_1",
        reason: "waiting for approval",
      },
    ]);
    write("b.trajectory.jsonl", [
      {
        id: "trj_seg2",
        started_at: "2026-01-03T00:00:00.000Z",
        attributes: { trajectory_id: "run_1", episode_id: "ep2", host: "w2", recovery: true },
      },
      { type: "tool_call", id: "evt_1", started_at: "2026-01-01T00:00:01.000Z", tool_name: "lookup" },
      { type: "resume", id: "evt_3", started_at: "2026-01-03T00:00:00.000Z" },
      { type: "message", id: "evt_4", started_at: "2026-01-03T00:00:01.000Z", content: "done" },
    ]);
    fs.writeFileSync(
      path.join(dir, "c.trajectory.jsonl"),
      '{"id":"trj_other","started_at":"2026-01-02T00:00:00.000Z"}\n{"type":"message"',
    );
    fs.writeFileSync(path.join(dir, ".hidden.trajectory.jsonl"), '{"id":"trj_hidden"}\n');
    const store = jsonlTrajectories(dir);
    const run = (await store.get("run_1"))!;
    expect(run.events.map((e) => e.id)).toEqual(["evt_1", "evt_2", "evt_3", "evt_4"]);
    expect(run.episodes).toBe(2);
    expect(run.suspends[0]).toMatchObject({ approval_id: "apr_1", elapsed_ms: 2 * 86_400_000 - 2000 });
    expect(run.active_ms).toBe(3000);
    expect(run.status).toBe("completed");
    expect(run.segments_detail[1]?.attributes.recovery).toBe(true);
    expect((await store.list({ scope: null })).map((r) => r.trajectory_id)).toEqual(["trj_other", "run_1"]);
    expect((await store.list({ scope: ["acme"] })).map((r) => r.trajectory_id)).toEqual(["run_1"]);
    expect(await store.get("trj_hidden")).toBeUndefined();

    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const { source } = await admin.sources.add({ kind: "trajectories", dir });
    expect((await admin.runs.list()).length).toBe(2);
    expect((await admin.runs.get(source.id, "run_1")).trajectory_id).toBe("run_1");
    const globex = await tc.as("g", "viewer", { tenants: ["globex"] });
    expect(await globex.runs.list()).toEqual([]);
    await expect(globex.runs.get(source.id, "run_1")).rejects.toMatchObject({ code: "console.not_found" });
    const pg = await admin.sources.add({ kind: "trajectories", dsn: "postgres://ro@db/x" });
    await expect(admin.runs.get(pg.source.id, "x")).rejects.toMatchObject({ code: "console.not_implemented" });
  });
});

describe("source registry and config", () => {
  it("validates reply URLs, returns HITL credentials once, rotates secrets", async () => {
    expect(() => validateReplyUrl("http://127.0.0.1:3000/hitl/console", "console")).not.toThrow();
    expect(() => validateReplyUrl("http://127.0.0.1:3000/hitl", "console")).toThrow(/name segment/);
    expect(() => validateReplyUrl("ftp://x/console", "console")).toThrow(/http/);
    expect(() => validateReplyUrl("http://u:p@x/console", "console")).toThrow(/credentials/);
    expect(() => validateReplyUrl("nope", "console")).toThrow(/URL/);
    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const created = await admin.sources.add({ kind: "hitl", name: "refunds" });
    expect(created.webhook?.secret).toMatch(/^whsec_/);
    expect(created.console_url).toMatch(/^http:\/\/hsrc_/);
    const repeat = await admin.sources.add({ kind: "hitl", name: "refunds" });
    expect(repeat.webhook).toBeUndefined();
    const rotated = await admin.sources.rotateSecret(created.source.id);
    expect(rotated.webhook.secret).not.toBe(created.webhook?.secret);
    const viewer = await tc.as("v", "viewer");
    expect((await viewer.sources.list("hitl"))[0]?.config).toEqual({});
    expect((await admin.sources.list()).map((s) => s.id)).toContain("console");
    await expect(admin.sources.add({ kind: "nope" as never })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.sources.add({ kind: "evals", dir: "/does/not/exist" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    const store = await admin.sources.add({ kind: "hitl_store", dsn: "postgres://ro@db/hitl" });
    await expect(admin.request("GET", `/api/v1/sources/${store.source.id}/approvals`)).rejects.toMatchObject({
      code: "console.not_implemented",
    });
    await admin.sources.remove(created.source.id);
    await expect(admin.sources.remove(created.source.id)).rejects.toMatchObject({ code: "console.not_found" });
  });

  it("reads console.yaml with flags over env over file over defaults", () => {
    const home = scratch();
    fs.mkdirSync(path.join(home, "runs"));
    fs.writeFileSync(
      path.join(home, "console.yaml"),
      'port: 8080\nauth: { mode: tailscale }\nusers: { "dana@example.com": controller, "ops@acme.com": { role: viewer, tenants: [acme] } }\nsources:\n  - { kind: evals, dir: runs }\ncache: { output: false }\n',
    );
    const file = readConfigFile(home);
    const config = resolveConfig(file, { VIEWPORT_CONSOLE_PORT: "9090" }, { host: "0.0.0.0" });
    expect(config).toMatchObject({
      host: "0.0.0.0",
      port: 9090,
      auth: { mode: "tailscale" },
      cache: { output: false },
    });
    expect(config.users["ops@acme.com"]).toEqual({ role: "viewer", tenants: ["acme"] });
    expect((config.sources[0] as { dir: string }).dir).toBe(path.join(home, "runs"));
    expect(resolveConfig({}, {}).port).toBe(7071);
    expect(() => resolveConfig({}, { VIEWPORT_CONSOLE_PORT: "x" })).toThrow(/port/);
    expect(() => resolveConfig({}, { VIEWPORT_CONSOLE_AUTH: "magic" })).toThrow(/auth mode/);
    expect(
      resolveConfig({}, { VIEWPORT_CONSOLE_CACHE_OUTPUT: "false", VIEWPORT_CONSOLE_AUTO_PAIR: "false" }),
    ).toMatchObject({ cache: { output: false }, auto_pair: false });
    fs.writeFileSync(path.join(home, "console.yaml"), "port: [1]\n");
    expect(() => readConfigFile(home)).toThrow(/port/);
    fs.writeFileSync(path.join(home, "console.yaml"), "a: [\n");
    expect(() => readConfigFile(home)).toThrow();
    expect(readConfigFile(scratch())).toEqual({});
  });
});
