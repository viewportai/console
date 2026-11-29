import type { Receipt } from "@viewportai/console/client";
import { ConsoleApiError } from "@viewportai/console/client";
import { describe, expect, it } from "vitest";
import { connectionInfo } from "../src/components/status";
import { isolationWarning } from "../src/features/daemons/DaemonsPage";
import { argsSummary } from "../src/features/inbox/InboxPage";
import { pairFailure } from "../src/features/pair/PairPage";
import {
  chainOf,
  filterReceipts,
  hashedFields,
  lifecycles,
  resultOf,
  toJsonl,
  toolOf,
} from "../src/features/receipts/model";
import { whereItRan } from "../src/features/runs/RunsPage";
import { eventSummary } from "../src/features/sessions/EventsView";
import { matchesQuery } from "../src/features/sessions/SessionsPage";
import { canControlDaemon, describeError, permissionsOf } from "../src/lib/app";
import { cspSafeStyleElementsSupported, installCspSafeStyleElements } from "../src/lib/csp-styles";
import { groupFingerprint } from "../src/lib/fingerprint";
import {
  captureFragment,
  clearCaptured,
  installFragmentListener,
  onFragment,
  readCaptured,
  setCaptured,
} from "../src/lib/fragment";
import { canonicalJson, diffLines, formatBytes, jsonBytes, jsonLines, parseJson } from "../src/lib/json";
import { faviconWithBadge, titleFor } from "../src/lib/notify";

describe("roles and scopes (DESIGN 3.5)", () => {
  it("maps scopes to what the UI shows", () => {
    expect(permissionsOf({ scopes: ["read"] })).toEqual({ approve: false, control: false, admin: false });
    expect(permissionsOf({ scopes: ["read", "control", "approve"] })).toEqual({
      approve: true,
      control: true,
      admin: false,
    });
    expect(permissionsOf(undefined).admin).toBe(false);
  });
  it("min(Console role, peer role): a daemon that paired Console as a viewer is never controllable", () => {
    const controller = permissionsOf({ scopes: ["read", "control"] });
    expect(canControlDaemon(controller, "controller")).toBe(true);
    expect(canControlDaemon(controller, "viewer")).toBe(false);
    expect(canControlDaemon(permissionsOf({ scopes: ["read"] }), "controller")).toBe(false);
  });
  it("describes errors in plain words", () => {
    expect(describeError(new ConsoleApiError(403, "console.forbidden", "No."))).toEqual({
      code: "console.forbidden",
      message: "No.",
      status: 403,
    });
    expect(describeError(new TypeError("fetch failed")).code).toBe("network");
    expect(describeError(new Error("x")).message).toBe("x");
    expect(describeError("odd").message).toBe("odd");
  });
});

describe("pairing copy and fingerprints (DESIGN 4.4, 4.7)", () => {
  it("groups fingerprints in fours, as the daemon prints them", () => {
    expect(groupFingerprint("vpd_k3x9qm2a7fpdhw4cn8eetb5rzq")).toEqual([
      "vpd_k3x9",
      "qm2a",
      "7fpd",
      "hw4c",
      "n8ee",
      "tb5r",
      "zq",
    ]);
    expect(groupFingerprint("plain")).toEqual(["plain"]);
  });
  it("explains each pairing failure by its code, verbatim, with unverified claims flagged", () => {
    const used = pairFailure(
      new ConsoleApiError(410, "console.pair_link_used", "This pairing link was already used (unverified).", {
        reject: { code: "daemon.pair_offer_invalid" },
        unverified: true,
      }),
    );
    expect(used).toMatchObject({ title: "This link is used or expired", retry: false, unverified: true });
    expect(used.body).toBe("This pairing link was already used (unverified).");
    expect(
      pairFailure(new ConsoleApiError(409, "console.pair_not_confirmed", "x", { unverified: true })),
    ).toMatchObject({
      retry: true,
      unverified: true,
    });
    expect(pairFailure(new ConsoleApiError(403, "console.pair_refused", "x", { unverified: true })).retry).toBe(false);
    expect(
      pairFailure(new ConsoleApiError(504, "console.pair_unreachable", "The daemon is unreachable.")),
    ).toMatchObject({
      retry: true,
      unverified: false,
      body: "The daemon is unreachable.",
    });
    expect(pairFailure(new ConsoleApiError(502, "console.pair_failed", "x")).title).toBe(
      "The pairing handshake failed",
    );
    expect(pairFailure(new ConsoleApiError(400, "console.pair_target_forbidden", "no metadata")).retry).toBe(false);
    expect(
      pairFailure(new ConsoleApiError(409, "console.conflict", "x", { reason: "already_paired", role: "controller" }))
        .alreadyPaired,
    ).toEqual({ role: "controller" });
    expect(pairFailure(new Error("boom")).title).toBe("Pairing failed");
  });
  it("warns plainly about daemons without child isolation, and only then", () => {
    expect(isolationWarning({ child_isolation: "none", name: "build-box", daemon_id: "vpd_a" })).toBe(
      "Agents on build-box run without isolation. If they run as the same OS user, they can read the daemon's home and this Console's key.",
    );
    expect(isolationWarning({ child_isolation: "home", name: "x", daemon_id: "vpd_a" })).toBeUndefined();
  });
  it("labels connection states, refused as unverified", () => {
    expect(connectionInfo({ connection: { status: "online", path: "relay" }, last_seen_at: null }).label).toBe(
      "online · relay",
    );
    expect(
      connectionInfo({
        connection: {
          status: "refused",
          reason: { code: "console.x", message: "", details: { reject: { code: "daemon.peer_unknown" } } },
        },
        last_seen_at: null,
      }),
    ).toMatchObject({ label: "refused (unverified)", detail: "daemon.peer_unknown" });
    expect(connectionInfo({ connection: { status: "offline" }, last_seen_at: null }).label).toBe("offline");
    expect(connectionInfo({ connection: { status: "connecting" }, last_seen_at: null }).label).toBe("connecting");
  });
});

describe("secrets in the fragment (DESIGN 4.2 step 1, 11 row 13)", () => {
  it("reads the fragment and strips it from history at once", () => {
    window.history.replaceState(null, "", "/pair?x=1#v=1&k=abc&s=secret");
    captureFragment();
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/pair?x=1");
    expect(readCaptured("/pair")?.params.get("s")).toBe("secret");
    expect(readCaptured("/login")).toBeUndefined();
    clearCaptured("/login");
    expect(readCaptured("/pair")?.params.get("s")).toBe("secret");
    clearCaptured("/pair");
    expect(readCaptured("/pair")).toBeUndefined();
    setCaptured("/login", "t=abc");
    expect(readCaptured("/login")?.params.get("t")).toBe("abc");
    window.history.replaceState(null, "", "/inbox");
    captureFragment();
    expect(readCaptured("/login")?.raw).toBe("t=abc");
  });
});

describe("fragments that arrive by hashchange", () => {
  it("are captured, stripped and announced", () => {
    window.history.replaceState(null, "", "/pair");
    const off = installFragmentListener();
    const seen: string[] = [];
    const unsub = onFragment((p) => seen.push(p));
    window.location.hash = "#v=1&s=late";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(seen).toEqual(["/pair"]);
    expect(window.location.hash).toBe("");
    expect(readCaptured("/pair")?.params.get("s")).toBe("late");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(seen).toHaveLength(1);
    unsub();
    off();
    clearCaptured("/pair");
  });
});

describe("receipts (DESIGN 8.2)", () => {
  const r = (seq: number, over: Record<string, unknown>) => ({
    id: `r${seq}`,
    seq,
    at: `2026-11-25T10:00:0${seq}Z`,
    prev_digest: null,
    entry_digest: `sha256:${seq}`,
    kind: "decision",
    ...over,
  });
  const list = [
    r(1, { kind: "approval_requested", approval_id: "apr_1", action: { tool: "issue_refund", args_digest: "d" } }),
    r(2, { kind: "approval_response", approval_id: "apr_1", answer: "approve", by: "console:dana" }),
    r(3, { kind: "approval_decided", approval_id: "apr_1", status: "approved", by: "console:dana" }),
    r(4, { kind: "decision", approval_id: "apr_1", effect: "ask", tenant: "acme" }),
    r(5, { kind: "operator_action", action: "session_stop", by: "console:sam" }),
  ];
  it("groups by approval into a lifecycle in order", () => {
    const { groups, other } = lifecycles(list as never);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries.map((e) => e.kind)).toEqual([
      "decision",
      "approval_requested",
      "approval_response",
      "approval_decided",
    ]);
    expect(groups[0]!.outcome).toBe("approved");
    expect(groups[0]!.tool).toBe("issue_refund");
    expect(other.map((e) => e.seq)).toEqual([5]);
  });
  it("filters by tool, result and time", () => {
    expect(filterReceipts(list as never, { tool: "issue_refund" }).map((e) => e.seq)).toEqual([1]);
    expect(filterReceipts(list as never, { status: "session_stop" }).map((e) => e.seq)).toEqual([5]);
    expect(filterReceipts(list as never, { range: "1h", now: Date.parse("2026-11-25T12:00:00Z") })).toEqual([]);
    expect(filterReceipts(list as never, { range: "all" })).toHaveLength(5);
    expect(resultOf(r(9, { ok: false }) as never)).toBe("failed");
    expect(resultOf(r(9, {}) as never)).toBe("");
    expect(toolOf(list[4] as never)).toBeUndefined();
    expect(chainOf(list[3] as never)).toBe("acme");
  });
  it("shows the entry as hashed: everything but the digests, in canonical JSON", () => {
    const fields = hashedFields(list[1] as never);
    expect(fields).not.toHaveProperty("entry_digest");
    expect(canonicalJson(fields)).toBe(
      '{"answer":"approve","approval_id":"apr_1","at":"2026-11-25T10:00:02Z","by":"console:dana","id":"r2","kind":"approval_response","seq":2}',
    );
    expect(toJsonl(list.slice(0, 2) as never).split("\n")).toHaveLength(3);
  });
});

describe("json helpers", () => {
  it("diffs edited args line by line", () => {
    const d = diffLines('{\n  "a": 1\n}', '{\n  "a": 2\n}');
    expect(d.filter((x) => x.op !== "same").map((x) => `${x.op}:${x.text.trim()}`)).toEqual([
      'del:"a": 1',
      'add:"a": 2',
    ]);
  });
  it("tokenizes JSON for the args view", () => {
    expect(jsonLines({ a: [1, "x"], b: {} }).length).toBe(7);
    expect(jsonLines(Number.NaN)[0]).toEqual([{ t: "n", v: "null" }]);
    expect(canonicalJson([undefined, { b: 1, a: undefined }])).toBe('[null,{"b":1}]');
  });
  it("parses edits and sizes values", () => {
    expect(parseJson("{")).toMatchObject({ ok: false });
    expect(parseJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(jsonBytes({ a: "é" })).toBe(10);
    expect(formatBytes(10)).toBe("10 B");
    expect(formatBytes(20_000)).toBe("20 KiB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MiB");
  });
});

describe("small displays", () => {
  it("summarizes args, events, runs and sessions", () => {
    expect(argsSummary({ command: "ls -la", x: 1 })).toBe("ls -la");
    expect(argsSummary({ amount: 900, order_id: "A-1" })).toBe("amount: 900, order_id: A-1");
    expect(argsSummary({})).toBe("{}");
    expect(argsSummary([1])).toBe("[1]");
    expect(eventSummary({ type: "status", status: "running", previous: null })).toBe("start → running");
    expect(eventSummary({ type: "model_call", model: "m", usage: { input_tokens: 1, output_tokens: 2 } })).toBe(
      "m 1 in / 2 out",
    );
    expect(eventSummary({ type: "exit", exit_code: 0, signal: null })).toBe("code 0");
    expect(eventSummary({ type: "nope" })).toBe("");
    expect(
      whereItRan({
        "host.name": "w3",
        "process.pid": 1,
        "viewport.durable.workflow_id": "wf",
        "viewport.durable.step_id": "s2",
      }),
    ).toBe("host w3 · pid 1 · workflow wf · step s2");
    expect(whereItRan(undefined)).toBe("");
    const s = {
      id: "ses_1",
      daemon_id: "vpd_a",
      name: "Fix Build",
      runner: "codex",
      cwd: "/src",
      tenant: "acme",
    } as never;
    expect(matchesQuery(s, "fix")).toBe(true);
    expect(matchesQuery(s, "ACME")).toBe(true);
    expect(matchesQuery(s, "nothing")).toBe(false);
    expect(matchesQuery(s, undefined)).toBe(true);
  });
  it("puts the pending count in the title and the favicon", () => {
    expect(titleFor(0)).toBe("Viewport Console");
    expect(titleFor(3, "Inbox")).toBe("(3) Inbox · Viewport Console");
    expect(decodeURIComponent(faviconWithBadge(3))).toContain(">3</text>");
    expect(decodeURIComponent(faviconWithBadge(120))).toContain("99+");
    expect(decodeURIComponent(faviconWithBadge(0))).not.toContain("<circle");
  });
  it("reports constructable stylesheets as unavailable in jsdom, and installs nothing", () => {
    expect(cspSafeStyleElementsSupported()).toBe(false);
    expect(installCspSafeStyleElements()).toBe(false);
  });
});

describe("operator input receipts in the browser", () => {
  const input = (seq: number, at: string, session = "s1", by = "console:local", bytes = 1) =>
    ({
      id: `r${seq}`,
      seq,
      at,
      kind: "operator_action",
      action: "session_input",
      session_id: session,
      by,
      input_bytes: bytes,
      prev_digest: null,
      entry_digest: `d${seq}`,
    }) as Receipt;
  const other = (seq: number) =>
    ({
      id: `o${seq}`,
      seq,
      at: "2026-11-28T10:41:40Z",
      kind: "approval_decided",
      prev_digest: null,
      entry_digest: "x",
    }) as Receipt;

  it("folds consecutive inputs by one principal to one session into a row, keeping every entry", async () => {
    const { groupInputs, flattenRows } = await import("../src/features/receipts/model");
    const list = [
      input(5, "2026-11-28T10:41:31Z", "s1", "console:local", 3),
      input(4, "2026-11-28T10:41:10Z"),
      input(3, "2026-11-28T10:41:02Z"),
      input(2, "2026-11-28T10:41:01Z", "s2"),
      other(1),
      input(0, "2026-11-28T10:40:00Z", "s2", "console:dana"),
    ];
    const rows = groupInputs(list);
    expect(rows.map((r) => r.kind)).toEqual(["inputs", "entry", "entry", "entry"]);
    const run = rows[0] as Extract<(typeof rows)[number], { kind: "inputs" }>;
    expect(run.entries.map((e) => e.seq)).toEqual([5, 4, 3]);
    expect(run.bytes).toBe(5);
    expect([run.first_at, run.last_at]).toEqual(["2026-11-28T10:41:02Z", "2026-11-28T10:41:31Z"]);
    expect(flattenRows(rows, new Set())).toHaveLength(4);
    const open = flattenRows(rows, new Set([run.key]));
    expect(open).toHaveLength(7);
    expect(open.slice(1, 4).every((r) => r.kind === "entry" && r.nested)).toBe(true);
  });
});

describe("long paths in headers", () => {
  it("are shortened in the middle, keeping the start and the last segments", async () => {
    const { middleTruncate } = await import("../src/lib/visible");
    expect(middleTruncate("/tmp/a", 56)).toBe("/tmp/a");
    const long = "/Users/someone/projects/viewportai/console/packages/web/src/features/sessions";
    const short = middleTruncate(long, 40);
    expect([...short]).toHaveLength(40);
    expect(short.startsWith("/Users/someone")).toBe(true);
    expect(short.endsWith("features/sessions")).toBe(true);
    expect(short).toContain("…");
    expect(middleTruncate("😀".repeat(30), 11)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});
