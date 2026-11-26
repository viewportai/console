import { screen } from "@testing-library/react";
import type { SessionView } from "@viewportai/console/client";
import { describe, expect, it } from "vitest";
import { Conversation } from "../src/features/sessions/Conversation";
import {
  type EventRecordLike,
  foldConversation,
  formatCost,
  outputBytes,
  toBase64Url,
  truncationFor,
  truncationsOf,
  usageTotals,
} from "../src/features/sessions/model";
import { me, renderApp } from "./render";

const rec = (seq: number, event: EventRecordLike["event"]): EventRecordLike => ({
  session_id: "ses_1",
  seq,
  at: new Date(Date.parse("2026-11-25T10:00:00Z") + seq * 100).toISOString(),
  event,
});

describe("conversation folding (DESIGN 5.3)", () => {
  it("merges partial messages by id and lets the final one supersede them", () => {
    const rows = foldConversation([
      rec(1, { type: "message", message_id: "m1", role: "assistant", content: "Hel", partial: true }),
      rec(2, { type: "message", message_id: "m1", role: "assistant", content: "lo", partial: true }),
      rec(3, { type: "message", message_id: "m1", role: "assistant", content: "Hello." }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "message", content: "Hello.", streaming: false });
    const streaming = foldConversation([
      rec(1, { type: "message", message_id: "m1", role: "assistant", content: "Hel", partial: true }),
      rec(2, { type: "message", message_id: "m1", role: "assistant", content: "lo", partial: true }),
    ]);
    expect(streaming[0]).toMatchObject({ content: "Hello", streaming: true });
  });

  it("collapses tool calls by call id, and pairs approvals with their outcome", () => {
    const rows = foldConversation([
      rec(4, { type: "tool_call", call_id: "c1", tool_name: "Bash", args: { command: "ls" }, status: "started" }),
      rec(5, {
        type: "approval_requested",
        approval_id: "apr_1",
        action: { tool_name: "Bash", args: { command: "rm" } },
        action_digest: "sha256:x",
        expires_at: "x",
      }),
      rec(6, {
        type: "approval_resolved",
        approval_id: "apr_1",
        decision: "allow",
        resolved_by: "peer:vpp_x",
        actor: "dana",
      }),
      rec(7, { type: "tool_call", call_id: "c1", tool_name: "Bash", args: {}, status: "completed", result: "ok" }),
      rec(8, { type: "approval_resolved", approval_id: "apr_9", decision: "deny", resolved_by: "local" }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["tool", "approval", "approval"]);
    expect(rows[0]).toMatchObject({ status: "completed", result: "ok", args: { command: "ls" } });
    expect(rows[1]).toMatchObject({ decision: { decision: "allow", actor: "dana" } });
    expect(rows[2]).toMatchObject({ approval_id: "apr_9", decision: { decision: "deny" } });
  });

  it("keeps notable statuses, exits, errors, usage and unknown events; skips output", () => {
    const rows = foldConversation([
      rec(1, { type: "status", status: "running", previous: null }),
      rec(2, { type: "status", status: "waiting_input", previous: "running" }),
      rec(3, { type: "output", stream: "stdout", data: "x" }),
      rec(4, { type: "model_call", model: "m", usage: { input_tokens: 10, output_tokens: 2, cost_usd: 0.004 } }),
      rec(5, { type: "model_call", usage: { input_tokens: 5, output_tokens: 1 } }),
      rec(6, { type: "error", error: { code: "daemon.x", message: "boom" } }),
      rec(7, { type: "exit", exit_code: 1, signal: null }),
      rec(8, { type: "future_thing", detail: 1 }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["status", "model", "model", "error", "exit", "generic"]);
    expect(usageTotals(rows)).toEqual({ input: 15, output: 3, cost: 0.004 });
    expect(usageTotals([])).toEqual({ input: 0, output: 0, cost: null });
    expect(formatCost(0.004)).toBe("$0.0040");
    expect(formatCost(0.031)).toBe("$0.031");
  });

  it("orders by seq even when events arrive out of order (hole fills)", () => {
    const rows = foldConversation([
      rec(3, { type: "message", message_id: "m2", role: "assistant", content: "second" }),
      rec(1, { type: "message", message_id: "m1", role: "user", content: "first" }),
    ]);
    expect(rows.map((r) => (r as { content: string }).content)).toEqual(["first", "second"]);
  });
});

describe("truncation markers are never shown as complete (DESIGN 5.3)", () => {
  it("reads the digests, by dotted path", () => {
    const e = {
      type: "tool_call",
      truncated: true,
      truncated_digests: { args: "sha256:a", "error.message": "sha256:b" },
    };
    expect(truncationsOf(e)).toEqual([
      { path: "args", digest: "sha256:a" },
      { path: "error.message", digest: "sha256:b" },
    ]);
    expect(truncationFor(truncationsOf(e), "error")?.digest).toBe("sha256:b");
    expect(truncationFor(truncationsOf(e), "result")).toBeUndefined();
    expect(truncationsOf({ type: "x" })).toEqual([]);
    // truncated without digests still means something was cut.
    expect(truncationFor(truncationsOf({ type: "x", truncated: true }), "content")?.path).toBe("event");
  });

  it("renders a Truncated chip with the digest on a truncated message", async () => {
    const rows = foldConversation([
      rec(1, {
        type: "message",
        message_id: "m1",
        role: "assistant",
        content: "the start of a very long",
        truncated: true,
        truncated_digests: { content: "sha256:feedface00112233445566778899" },
      }),
    ]);
    await renderApp(<Conversation rows={rows} loading={false} session={session} daemonId="vpd_a" control={false} />);
    const chip = document.querySelector("[data-truncated]");
    expect(chip?.getAttribute("data-truncated")).toBe("content");
    expect(chip?.textContent).toContain("Truncated");
    expect(chip?.textContent).toContain("sha256:feedface00");
  });
});

const session = {
  id: "ses_1",
  daemon_id: "vpd_a",
  runner: "claude-code",
  cwd: "/tmp",
  status: "waiting_input",
  created_at: "2026-11-25T10:00:00Z",
  last_seq: 1,
  pending_approvals: [],
} as unknown as SessionView;

describe("role gating: the server enforces, the UI hides (DESIGN 3.5)", () => {
  it("offers the message box only to a controller of a controllable daemon", async () => {
    await renderApp(<Conversation rows={[]} loading={false} session={session} daemonId="vpd_a" control />, {
      me: me("controller"),
    });
    expect(screen.getByLabelText("Message the agent")).toBeTruthy();
  });
  it("hides it for a viewer", async () => {
    await renderApp(<Conversation rows={[]} loading={false} session={session} daemonId="vpd_a" control={false} />, {
      me: me("viewer"),
    });
    expect(screen.queryByLabelText("Message the agent")).toBeNull();
  });
});

describe("terminal bytes", () => {
  it("decodes base64url output and encodes input", () => {
    expect(outputBytes({ data: "hi" })).toBe("hi");
    expect([...(outputBytes({ data_b64: toBase64Url("é\u001b[A") }) as Uint8Array)]).toEqual([
      0xc3, 0xa9, 0x1b, 0x5b, 0x41,
    ]);
    expect(outputBytes({})).toBe("");
    expect(toBase64Url("??>")).toBe("Pz8-");
  });
});
