/**
 * A session's events folded into what the Conversation view shows (DESIGN 5.3): messages with partials merged by
 * `message_id` (the final one supersedes), tool calls collapsed by `call_id`, approvals with their outcome, usage per
 * model call. Unknown event types pass through as generic rows. Every row keeps the event's truncation markers.
 */

export interface EventRecordLike {
  session_id: string;
  seq: number;
  at: string;
  event: { type: string; [key: string]: unknown };
}

export interface Truncation {
  /** Dotted field path (`content`, `args`, `error.message`). */
  path: string;
  /** `sha256:...` over the JCS of the original value. */
  digest: string;
}

export type ConversationRow =
  | {
      kind: "message";
      key: string;
      seq: number;
      at: string;
      role: string;
      content: string;
      streaming: boolean;
      truncations: Truncation[];
    }
  | {
      kind: "tool";
      key: string;
      seq: number;
      at: string;
      call_id: string;
      tool_name: string;
      args: unknown;
      status: "started" | "completed" | "failed";
      result?: unknown;
      error?: { type: string; message: string };
      ended_at?: string;
      truncations: Truncation[];
    }
  | {
      kind: "approval";
      key: string;
      seq: number;
      at: string;
      approval_id: string;
      tool_name: string;
      args: unknown;
      args_truncated: boolean;
      reason?: string;
      expires_at?: string;
      decision?: { decision: string; resolved_by: string; actor?: string; reason?: string; at: string };
      truncations: Truncation[];
    }
  | {
      kind: "model";
      key: string;
      seq: number;
      at: string;
      model?: string;
      usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cost_usd?: number };
    }
  | { kind: "status"; key: string; seq: number; at: string; status: string; previous: string | null }
  | { kind: "exit"; key: string; seq: number; at: string; exit_code: number | null; signal: string | null }
  | { kind: "error"; key: string; seq: number; at: string; code: string; message: string; truncations: Truncation[] }
  | { kind: "generic"; key: string; seq: number; at: string; type: string; event: Record<string, unknown> };

export function truncationsOf(event: Record<string, unknown>): Truncation[] {
  if (event.truncated !== true) return [];
  const digests = (event.truncated_digests ?? {}) as Record<string, unknown>;
  const list = Object.entries(digests)
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .map(([path, digest]) => ({ path, digest }));
  // `truncated: true` with no digests still means something was cut; never show it as complete.
  return list.length > 0 ? list : [{ path: "event", digest: "" }];
}

/** Truncations that apply to one field (exact path or a sub-path). */
export function truncationFor(truncations: readonly Truncation[], field: string): Truncation | undefined {
  return truncations.find((t) => t.path === field || t.path.startsWith(`${field}.`) || t.path === "event");
}

// `exited` is left to the exit event, which carries the code: one end row, not two.
const NOTABLE_STATUS = new Set(["waiting_input", "failed", "stopped"]);

export function foldConversation(records: readonly EventRecordLike[]): ConversationRow[] {
  const rows: ConversationRow[] = [];
  const messages = new Map<string, number>();
  const tools = new Map<string, number>();
  const approvals = new Map<string, number>();
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  for (const r of sorted) {
    const e = r.event as Record<string, unknown> & { type: string };
    const truncations = truncationsOf(e);
    switch (e.type) {
      case "output":
        break;
      case "message": {
        const id = String(e.message_id);
        const i = messages.get(id);
        const partial = e.partial === true;
        const content = String(e.content ?? "");
        if (i === undefined) {
          messages.set(id, rows.length);
          rows.push({
            kind: "message",
            key: `m:${id}`,
            seq: r.seq,
            at: r.at,
            role: String(e.role),
            content,
            streaming: partial,
            truncations,
          });
        } else {
          const row = rows[i] as Extract<ConversationRow, { kind: "message" }>;
          // A delta appends; the final message carries the full content and supersedes the deltas.
          if (partial && row.streaming) row.content += content;
          else if (!partial) {
            row.content = content;
            row.streaming = false;
            row.truncations = truncations;
          }
        }
        break;
      }
      case "tool_call": {
        const id = String(e.call_id);
        const i = tools.get(id);
        const status = e.status as "started" | "completed" | "failed";
        if (i === undefined) {
          tools.set(id, rows.length);
          rows.push({
            kind: "tool",
            key: `t:${id}`,
            seq: r.seq,
            at: r.at,
            call_id: id,
            tool_name: String(e.tool_name),
            args: e.args,
            status,
            ...(e.result !== undefined ? { result: e.result } : {}),
            ...(e.error ? { error: e.error as { type: string; message: string } } : {}),
            ...(status !== "started" ? { ended_at: r.at } : {}),
            truncations,
          });
        } else {
          const row = rows[i] as Extract<ConversationRow, { kind: "tool" }>;
          row.status = status;
          if (status !== "started") row.ended_at = r.at;
          if (e.result !== undefined) row.result = e.result;
          if (e.error) row.error = e.error as { type: string; message: string };
          // The completed event may carry its own args (and truncation): keep what it says.
          if (e.args && Object.keys(e.args as object).length > 0) row.args = e.args;
          row.truncations = [...row.truncations.filter((t) => t.path !== "result"), ...truncations];
        }
        break;
      }
      case "approval_requested": {
        const id = String(e.approval_id);
        const action = (e.action ?? {}) as { tool_name?: string; args?: unknown };
        approvals.set(id, rows.length);
        rows.push({
          kind: "approval",
          key: `a:${id}`,
          seq: r.seq,
          at: r.at,
          approval_id: id,
          tool_name: String(action.tool_name ?? ""),
          args: action.args,
          args_truncated: e.args_truncated === true,
          ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
          ...(typeof e.expires_at === "string" ? { expires_at: e.expires_at } : {}),
          truncations,
        });
        break;
      }
      case "approval_resolved": {
        const id = String(e.approval_id);
        const i = approvals.get(id);
        const decision = {
          decision: String(e.decision),
          resolved_by: String(e.resolved_by),
          ...(typeof e.actor === "string" ? { actor: e.actor } : {}),
          ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
          at: r.at,
        };
        if (i !== undefined) (rows[i] as Extract<ConversationRow, { kind: "approval" }>).decision = decision;
        else
          rows.push({
            kind: "approval",
            key: `a:${id}`,
            seq: r.seq,
            at: r.at,
            approval_id: id,
            tool_name: "",
            args: undefined,
            args_truncated: false,
            decision,
            truncations,
          });
        break;
      }
      case "model_call":
        rows.push({
          kind: "model",
          key: `u:${r.seq}`,
          seq: r.seq,
          at: r.at,
          ...(typeof e.model === "string" ? { model: e.model } : {}),
          usage: (e.usage ?? { input_tokens: 0, output_tokens: 0 }) as Extract<
            ConversationRow,
            { kind: "model" }
          >["usage"],
        });
        break;
      case "status":
        if (NOTABLE_STATUS.has(String(e.status)))
          rows.push({
            kind: "status",
            key: `s:${r.seq}`,
            seq: r.seq,
            at: r.at,
            status: String(e.status),
            previous: (e.previous as string | null) ?? null,
          });
        break;
      case "exit":
        rows.push({
          kind: "exit",
          key: `x:${r.seq}`,
          seq: r.seq,
          at: r.at,
          exit_code: (e.exit_code as number | null) ?? null,
          signal: (e.signal as string | null) ?? null,
        });
        break;
      case "error": {
        const err = (e.error ?? {}) as { code?: string; message?: string };
        rows.push({
          kind: "error",
          key: `e:${r.seq}`,
          seq: r.seq,
          at: r.at,
          code: String(err.code ?? "error"),
          message: String(err.message ?? ""),
          truncations,
        });
        break;
      }
      default:
        rows.push({ kind: "generic", key: `g:${r.seq}`, seq: r.seq, at: r.at, type: String(e.type), event: e });
    }
  }
  return rows;
}

/** Totals for the session header: tokens and cost over every model call. */
export function usageTotals(rows: readonly ConversationRow[]) {
  let input = 0;
  let output = 0;
  let cost = 0;
  let costKnown = false;
  for (const r of rows)
    if (r.kind === "model") {
      input += r.usage.input_tokens;
      output += r.usage.output_tokens;
      if (typeof r.usage.cost_usd === "number") {
        cost += r.usage.cost_usd;
        costKnown = true;
      }
    }
  return { input, output, cost: costKnown ? cost : null };
}

export const formatTokens = (n: number) => n.toLocaleString("en-US");
export const formatCost = (usd: number) => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)}`;

/** Decode an output event's bytes to what the terminal writes. */
export function outputBytes(event: Record<string, unknown>): string | Uint8Array {
  if (typeof event.data === "string") return event.data;
  if (typeof event.data_b64 === "string") {
    const b64 = event.data_b64.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  return "";
}

/** Base64url of a string's UTF-8 bytes, for `session.input { data_b64 }`. */
export function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Output from a pipe (stdout, stderr) uses bare LF; a terminal needs CR LF or lines step right like a staircase.
 * Pty output is written raw.
 */
export function forTerminal(stream: unknown, data: string | Uint8Array): string | Uint8Array {
  if (stream === "pty") return data;
  if (typeof data === "string") return data.replace(/\r?\n/g, "\r\n");
  let extra = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 0x0a && data[i - 1] !== 0x0d) extra++;
  if (extra === 0) return data;
  const out = new Uint8Array(data.length + extra);
  let j = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a && data[i - 1] !== 0x0d) out[j++] = 0x0d;
    out[j++] = data[i]!;
  }
  return out;
}

/** The `terminal` flag this browser sent when it started a session, per session id (until the page reloads). */
const startedWithTerminal = new Map<string, boolean>();
export function rememberTerminal(sessionId: string, terminal: boolean): void {
  startedWithTerminal.set(sessionId, terminal);
}

/**
 * Whether a session runs on a pty, before or after it writes anything: a `terminal` field on the session when the
 * daemon reports one, else the kind of output it wrote (pty vs stdout/stderr), else the flag this browser sent at
 * start. Unknown is a pipe: `\n` still ends a line on a pty, while `\r` into a pipe would not, and resizing starts
 * as soon as pty output shows.
 */
export function isPtySession(input: {
  session: { id: string; terminal?: unknown } | undefined;
  outputStreams: readonly string[];
}): boolean {
  if (typeof input.session?.terminal === "boolean") return input.session.terminal;
  if (input.outputStreams.includes("pty")) return true;
  if (input.outputStreams.some((s) => s === "stdout" || s === "stderr")) return false;
  const started = input.session ? startedWithTerminal.get(input.session.id) : undefined;
  return started ?? false;
}

/** Rows that only mark a session's lifecycle (status changes, the exit), not anything said or done in it. */
export function hasConversation(rows: readonly ConversationRow[]): boolean {
  return rows.some((r) => r.kind !== "status" && r.kind !== "exit");
}
