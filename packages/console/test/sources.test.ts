import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit } from "@viewportai/core";
import { durableTrace, jsonl } from "@viewportai/core/store";
import { FakeClock } from "@viewportai/core/testing";
import { fileReceipts, ReceiptLog } from "@viewportai/hitl";
import { afterEach, describe, expect, it } from "vitest";
import { readConfigFile, resolveConfig } from "../src/config/config.js";
import { validateReplyUrl } from "../src/sources/registry.js";
import { createTestConsole } from "../src/testing/index.js";
import { RunSource } from "../src/trajectories/store.js";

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
    const pgReceipts = await admin.sources.add({ kind: "receipts", store: "postgres://ro@127.0.0.1:1/none" });
    const unreadable = await admin.sources.receipts(pgReceipts.source.id).catch((e) => e);
    expect(["console.not_supported", "console.source_unreachable"]).toContain(unreadable.code);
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

describe("trajectory stores (DESIGN 5.5, core's store)", () => {
  it("reads a run recorded as two episodes with a recovery and a suspend, stitched by core", async () => {
    const dir = scratch();
    const store = jsonl(dir);
    const clock = new FakeClock();
    const base = { store, trajectoryId: "run_1", tenant: "acme", clock } as const;
    await durableTrace(
      async () => {
        emit({ type: "tool_call", tool_name: "lookup", args: {} } as never);
        emit({ type: "suspend", wait_id: "apr_1", wait_for: "approval", reason: "waiting for approval" } as never);
        clock.advance(2 * 86_400_000);
      },
      { ...base, episodeId: "ep_1", input: "book" },
    );
    await durableTrace(
      async () => {
        emit({ type: "resume", wait_id: "apr_1" } as never);
        emit({ type: "message", role: "assistant", content: "done" } as never);
      },
      { ...base, episodeId: "ep_2" },
    );
    await durableTrace(async () => emit({ type: "message", role: "user", content: "hi" } as never), {
      store,
      trajectoryId: "run_2",
      tenant: "globex",
      episodeId: "ep_1",
      clock,
    });
    const source = new RunSource(store);
    const run = (await source.get("run_1", null))!;
    expect(run.episodes).toBe(2);
    expect(run.status).toBe("completed");
    expect(run.trajectory.events.map((e) => e.type)).toEqual(["tool_call", "suspend", "resume", "message"]);
    expect(run.trajectory.events.map((e) => (e as { episode_id?: string }).episode_id)).toEqual([
      "ep_1",
      "ep_1",
      "ep_2",
      "ep_2",
    ]);
    expect((await source.list({ scope: null })).map((r) => r.trajectory_id).sort()).toEqual(["run_1", "run_2"]);
    expect((await source.list({ scope: ["acme"] })).map((r) => r.trajectory_id)).toEqual(["run_1"]);
    expect(await source.list({ scope: null, status: "failed" })).toEqual([]);
    expect(await source.list({ scope: null, limit: 1, before: "zzz" })).toHaveLength(1);
    expect(await source.get("run_1", ["globex"])).toBeUndefined();
    expect(await source.get("run_1", null, "globex")).toBeUndefined();

    await using tc = await createTestConsole();
    const admin = await tc.as("ada", "admin");
    const { source: registered } = await admin.sources.add({ kind: "trajectories", dir });
    expect((await admin.runs.list()).length).toBe(2);
    const viaApi = await admin.runs.get(registered.id, "run_1");
    expect((viaApi.trajectory as unknown as { attributes: { status: string } }).attributes.status).toBe("completed");
    const globex = await tc.as("g", "viewer", { tenants: ["globex"] });
    expect((await globex.runs.list()).map((r) => r.trajectory_id)).toEqual(["run_2"]);
    await expect(globex.runs.get(registered.id, "run_1")).rejects.toMatchObject({ code: "console.not_found" });
    const pg = await admin.sources.add({ kind: "trajectories", dsn: "postgres://ro@db/x" }).catch((e) => e);
    expect(pg).toMatchObject({ code: "console.not_supported" });
    expect(pg.message).toMatch(/Postgres trajectory stores are not supported.*JSONL/);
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
    expect(created.console_url).toMatch(/^http:\/\/hsrc_[^:]+:whsec_[^@]+@console\.test\?k=whpk_/);
    expect(created.webhook).toBeUndefined();
    const repeat = await admin.sources.add({ kind: "hitl", name: "refunds" });
    expect(repeat.console_url).toBeUndefined();
    const rotated = await admin.sources.rotateSecret(created.source.id);
    expect(rotated.console_url).not.toBe(created.console_url);
    const plain = await admin.sources.add({ kind: "hitl", name: "plain", protocol: "webhook" });
    expect(plain.webhook?.secret).toMatch(/^whsec_/);
    await expect(admin.sources.add({ kind: "hitl", name: "x", protocol: "smoke" as never })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    const viewer = await tc.as("v", "viewer");
    expect((await viewer.sources.list("hitl"))[0]?.config).toEqual({});
    expect((await admin.sources.list()).map((s) => s.id)).toContain("console");
    await expect(admin.sources.add({ kind: "nope" as never })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.sources.add({ kind: "evals", dir: "/does/not/exist" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    await expect(admin.sources.add({ kind: "hitl_store", dsn: "mysql://x" })).rejects.toMatchObject({
      code: "console.invalid_request",
    });
    const store = await admin.sources.add({ kind: "hitl_store", dsn: "postgres://ro@127.0.0.1:1/hitl" });
    const failed = (await admin.request("GET", `/api/v1/sources/${store.source.id}/approvals`).catch((e) => e)) as {
      code: string;
    };
    expect(["console.not_supported", "console.source_unreachable"]).toContain(failed.code);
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
