import { jcsDigest } from "@viewportai/core";
import { PeerName, type PendingApprovalInfo, type SessionInfo } from "@viewportai/daemon/protocol";
import {
  ed25519WebhookHeaders,
  standardWebhookHeaders,
  statusRequestPayload,
  verifyStandardWebhook,
} from "@viewportai/hitl/crypto";
import { type Principal, requireOnDaemon, requireScope, requireTenant, tenantScope } from "../auth/principal.js";
import type { EventCache } from "../cache/event-cache.js";
import { hiddenOf } from "../cache/mask.js";
import { backoff, type Clock, type ClockTimer, isoAt, isoNow } from "../clock.js";
import type { DaemonHub } from "../daemons/hub.js";
import type { DaemonRegistry } from "../daemons/registry.js";
import { scopeClause } from "../daemons/session-store.js";
import { assertReplyTarget, type Lookup, pinnedReplyFetch, type ReplyTargetOptions } from "../daemons/ssrf.js";
import type { RequestBody } from "../daemons/transport.js";
import { ConsoleError, isConsoleError } from "../errors.js";
import type { IdGenerator } from "../ids.js";
import type { ConsoleChain } from "../receipts/chain.js";
import { type Database, json, parseJson, parseJsonOr, type SqlValue } from "../store/db.js";
import type { ReviewKey } from "../store/review-key.js";
import { Emitter } from "../util/emitter.js";
import { toBase64Url, utf8 } from "../util/encoding.js";
import { defined } from "../util/object.js";
import { isValidReason } from "../util/text.js";
import type { AnswerInput, AnswerResult, InboxItem, InboxStatus } from "./item.js";

/**
 * Gate rejections worth answering again: they say nothing about the decision (hitl 297db33), or refused only how
 * this answer was sent (an edit that still carries a redaction marker: answer again without it).
 */
const RETRYABLE_REJECTIONS = new Set(["hitl.identity_unavailable", "hitl.edit_touches_redacted"]);

/** Plain words for the gate's rejection codes (DESIGN 6.3 step 5: "shown with the code and plain words"). */
const REJECTION_MESSAGES: Record<string, string> = {
  "hitl.identity_unavailable": "The gate could not resolve your identity; try again.",
  "hitl.not_a_member": "You are not one of the approvers this request needs.",
  "hitl.self_approval": "The requester cannot approve their own action.",
  "hitl.digest_mismatch": "The action changed at the gate since it was shown.",
  "hitl.expired": "The approval expired at the gate.",
  "hitl.edits_redacted": "Edits are not allowed on redacted arguments.",
  "hitl.edit_touches_redacted":
    "The gate refused the edit: it still contains a redacted value, which would run in place of the secret. Approve without editing, or deny.",
  "hitl.not_found": "The gate does not know this approval.",
  "hitl.too_large":
    "The gate refused the answer as too large (its body limit is 1,000,000 bytes); shorten the reason or the edited args.",
};

/** How often pending console-channel items pull their status from the gate (DESIGN 6.1). */
export const SWEEP_MS = 60_000;
/** Per-daemon cap on pending inbox items (DESIGN 3.3). */
export const MAX_PENDING_PER_DAEMON = 200;
const TERMINAL: readonly InboxStatus[] = ["approved", "denied", "expired", "cancelled"];

/** What the inbox needs to know about a HITL source to answer through it. */
export interface HitlTarget {
  id: string;
  name: string;
  /** `console`: HITL's console channel (Ed25519-signed reviews); `webhook`: its plain webhook channel (HMAC). */
  protocol: "console" | "webhook";
  /** Where Reviews are POSTed (the gate's `webhooks()` path ending in the channel name). */
  reply_url?: string;
  /** `reply_url` may point at a private or shared range. */
  allow_private?: boolean;
  /** Standard Webhooks secret (`whsec_...`). */
  secret: string;
}

export interface HitlSourceLookup {
  hitl(sourceId: string): Promise<HitlTarget | undefined>;
}

/** HITL's `ApprovalRequest` as a channel delivers it (hitl `channel/types.ts`). `links` is dropped on ingest. */
export interface HitlApprovalRequest {
  approval_id: string;
  tool: string;
  args: unknown;
  args_digest: string;
  digest: string;
  risk: number;
  rules: string[];
  reason: string;
  requester: string | null;
  tenant: string | null;
  expires_at: string;
  approver: string;
  to: string | null;
  edits: boolean;
  answers: readonly string[];
  /** true when the gate's redact hook changed the args (DESIGN 6.2). */
  redacted?: boolean;
  call_id?: string;
}

/** HITL's approval status document (`statusDoc`): lifecycle fields only, never args. */
export interface HitlStatusDoc {
  approval_id: string;
  status: string;
  decided_by?: string | null;
  decided_at?: string | null;
  requirements?: { approver: string; quorum: number; satisfied: boolean }[];
}

export interface HitlDecided {
  approval_id: string;
  status: string;
  decided_by: string | null;
  decided_at: string | null;
  message?: string | null;
}

interface Internal {
  /** Daemon items: `last_seq` of the session when the approval was first seen (where its resolution follows). */
  seen_seq?: number;
}

interface Stored {
  item: InboxItem;
  internal: Internal;
}

interface OutboxRow {
  id: string;
  item_key: string;
  principal: string;
  digest: string;
  kind: "daemon" | "hitl";
  target: string;
  body: string;
  state: "pending" | "done" | "failed";
  attempts: number;
  next_at: number;
  expires_at: string;
  result: string | null;
  last_error: string | null;
}

export interface InboxOptions {
  db: Database;
  hub: DaemonHub;
  registry: DaemonRegistry;
  cache: EventCache;
  chain: ConsoleChain;
  sources: HitlSourceLookup;
  clock: Clock;
  ids: IdGenerator;
  fetch?: typeof fetch;
  /** Name resolution for the reply URL check before each send (tests). */
  lookup?: Lookup;
  /** Console's Ed25519 review key (DESIGN 6.1). */
  reviewKey: () => Promise<ReviewKey>;
  random?: () => number;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

const daemonKey = (daemonId: string, approvalId: string) => `d.${daemonId}.${approvalId}`;
const hitlKey = (sourceId: string, approvalId: string, approver: string) =>
  `h.${sourceId}.${approvalId}.${toBase64Url(utf8(approver))}`;

/** The answer and reason an outbox row carries, from the exact bytes it sends. */
function answerSent(row: OutboxRow): { answer: "approve" | "deny"; reason?: string } | undefined {
  try {
    const body = JSON.parse(row.body) as Record<string, unknown>;
    if (row.kind === "daemon") {
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      return { answer: body.decision === "allow" ? "approve" : "deny", ...(reason ? { reason } : {}) };
    }
    const data = (body.type === "approval.review" ? body.data : body) as Record<string, unknown>;
    if (data.answer !== "approve" && data.answer !== "deny") return undefined;
    const reason = typeof data.reason === "string" ? data.reason : undefined;
    return { answer: data.answer, ...(reason ? { reason } : {}) };
  } catch {
    return undefined;
  }
}

const statusFromHitl = (status: string): InboxStatus =>
  (["pending", "approved", "denied", "expired", "cancelled"] as const).find((s) => s === status) ?? "pending";

/**
 * The inbox (DESIGN 6): daemon approvals from `SessionInfo.pending_approvals`, HITL approvals from signed channel
 * deliveries, one item model, and answers through a durable outbox (exact bytes and one message id, persisted
 * before the first send, resumed on start).
 */
export class Inbox {
  readonly events = new Emitter<{ item: InboxItem }>();
  #timer: ClockTimer | undefined;
  #sweep: ClockTimer | undefined;
  #closed = false;
  #timerAt = Number.POSITIVE_INFINITY;
  readonly #sending = new Set<string>();

  constructor(private readonly o: InboxOptions) {
    o.hub.events.on("session", ({ daemon_id, session }) => void this.#reconcileSession(daemon_id, session));
    o.hub.events.on("pending", ({ daemon_id, sessions }) => void this.#reconcileDaemon(daemon_id, sessions));
    o.hub.events.on("daemon", ({ daemon_id }) => {
      if (o.hub.isOnline(daemon_id)) void this.drain(daemon_id).catch(() => {});
    });
    this.#armSweep();
  }

  // ---- store ---------------------------------------------------------------------------------------------

  #load(key: string): Stored | undefined {
    const row = this.o.db.get<{ item: string }>("SELECT item FROM inbox WHERE key = ?", key);
    return row ? parseJson<Stored>(row.item) : undefined;
  }

  #save(stored: Stored, emit = true): void {
    stored.item = withHidden(stored.item);
    const { item } = stored;
    const now = isoNow(this.o.clock);
    this.o.db.run(
      `INSERT INTO inbox (key, source_kind, source_id, approval_id, approver, status, tenant, expires_at, item, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET status = excluded.status, item = excluded.item, updated_at = excluded.updated_at,
         resolved_at = COALESCE(inbox.resolved_at, excluded.resolved_at), expires_at = excluded.expires_at`,
      item.key,
      item.source.kind,
      item.source.id,
      item.approval_id,
      item.approver ?? null,
      item.status,
      item.tenant,
      item.expires_at,
      json(stored),
      now,
      now,
      TERMINAL.includes(item.status) ? now : null,
    );
    if (emit) this.events.emit("item", item);
  }

  get(key: string, principal: Principal): InboxItem {
    const stored = this.#load(key);
    if (!stored) throw new ConsoleError("console.not_found", "No such inbox item.");
    requireTenant(principal, stored.item.tenant, "inbox item");
    return this.#forPrincipal(stored.item, principal);
  }

  /**
   * HITL counts one person once per approval (hitl 2dacaa5): when a principal already answered one approver's
   * delivery, their other deliveries of that approval are not theirs to answer. Shown per principal, refused on
   * answer, never sent as a review the gate would not count.
   */
  #answeredSibling(item: InboxItem, principal: Principal): boolean {
    if (item.source.kind !== "hitl") return false;
    return (
      this.o.db.get(
        `SELECT 1 FROM outbox o JOIN inbox i ON i.key = o.item_key
         WHERE i.source_id = ? AND i.approval_id = ? AND o.item_key != ? AND o.principal = ? AND o.state != 'failed'
           AND (o.result IS NULL OR json_extract(o.result, '$.outcome') IN ('decided', 'accepted', 'sending'))`,
        item.source.id,
        item.approval_id,
        item.key,
        principal.by,
      ) !== undefined
    );
  }

  #forPrincipal(stored: InboxItem, principal: Principal): InboxItem {
    const item = withHidden(stored);
    if (item.status !== "pending" || !this.#answeredSibling(item, principal)) return item;
    return {
      ...item,
      answerable: false,
      blocked: { code: "answered_by_you", message: "Already answered by you; another person must answer this one." },
    };
  }

  /**
   * Grouped by source, sorted by `expires_at` within a group (DESIGN 6.4). The tenant scope and the `tenant` filter
   * run inside the query, before the limit, so a page is always full of visible items. `after` is the
   * `key` of the last item of the previous page.
   */
  list(
    principal: Principal,
    query: { status?: InboxStatus; source_id?: string; tenant?: string; limit?: number; after?: string } = {},
  ): InboxItem[] {
    return this.page(principal, query).items;
  }

  page(
    principal: Principal,
    query: { status?: InboxStatus; source_id?: string; tenant?: string; limit?: number; after?: string } = {},
  ): { items: InboxItem[]; next: string | null } {
    const params: SqlValue[] = [];
    const where: string[] = [scopeClause("tenant", tenantScope(principal, query.tenant), params)];
    if (query.status) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.source_id) {
      where.push("source_id = ?");
      params.push(query.source_id);
    }
    if (query.after) {
      const anchor = this.o.db.get<{ source_id: string; expires_at: string }>(
        "SELECT source_id, expires_at FROM inbox WHERE key = ?",
        query.after,
      );
      if (anchor) {
        where.push("(source_id, expires_at, key) > (?, ?, ?)");
        params.push(anchor.source_id, anchor.expires_at, query.after);
      }
    }
    const limit = Math.min(Math.max(query.limit ?? 500, 1), 2000);
    const rows = this.o.db.all<{ item: string }>(
      `SELECT item FROM inbox WHERE ${where.join(" AND ")} ORDER BY source_id, expires_at, key LIMIT ?`,
      ...params,
      limit + 1,
    );
    const items = rows.slice(0, limit).map((r) => this.#forPrincipal(parseJson<Stored>(r.item).item, principal));
    return { items, next: rows.length > limit ? items.at(-1)!.key : null };
  }

  /** Pending counts per source, counted in the query under the principal's tenant scope. */
  counts(principal: Principal, tenant?: string): Record<string, number> {
    const params: SqlValue[] = [];
    const scope = scopeClause("tenant", tenantScope(principal, tenant), params);
    const rows = this.o.db.all<{ source_id: string; n: number }>(
      `SELECT source_id, COUNT(*) AS n FROM inbox WHERE status = 'pending' AND ${scope} GROUP BY source_id`,
      ...params,
    );
    return Object.fromEntries(rows.map((r) => [r.source_id, r.n]));
  }

  // ---- daemon items (DESIGN 6.1) -------------------------------------------------------------------------

  #pendingCount(daemonId: string): number {
    return this.o.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM inbox WHERE source_id = ? AND status = 'pending'",
      daemonId,
    )!.n;
  }

  async #reconcileSession(daemonId: string, session: SessionInfo): Promise<void> {
    const pendings = await this.#openApprovals(daemonId, session);
    const open = new Set(pendings.map((p) => p.approval_id));
    for (const pending of pendings) await this.#upsertDaemon(daemonId, session, pending);
    const rows = this.o.db.all<{ key: string }>(
      "SELECT key FROM inbox WHERE source_id = ? AND status = 'pending' AND source_kind = 'daemon'",
      daemonId,
    );
    for (const { key } of rows) {
      const stored = this.#load(key)!;
      if (stored.item.session?.session_id !== session.id || open.has(stored.item.approval_id)) continue;
      await this.#resolveDaemon(daemonId, stored);
    }
  }

  async #reconcileDaemon(daemonId: string, sessions: SessionInfo[]): Promise<void> {
    const open = new Set<string>();
    for (const session of sessions) {
      for (const p of await this.#openApprovals(daemonId, session)) open.add(p.approval_id);
      await this.#reconcileSession(daemonId, session);
    }
    const rows = this.o.db.all<{ key: string }>(
      "SELECT key FROM inbox WHERE source_id = ? AND status = 'pending' AND source_kind = 'daemon'",
      daemonId,
    );
    for (const { key } of rows) {
      const stored = this.#load(key)!;
      if (!open.has(stored.item.approval_id)) await this.#resolveDaemon(daemonId, stored);
    }
  }

  /**
   * Every open approval of a session. `SessionInfo` is a summary on the wire (3.6 "Size"): it lists the 8 oldest and
   * carries `pending_approvals_count` when more are open. Then Console collects them from the session's
   * `approval_requested` events minus its `approval_resolved` ones (DESIGN 6.1).
   */
  async #openApprovals(daemonId: string, session: SessionInfo): Promise<PendingApprovalInfo[]> {
    const shown = session.pending_approvals;
    const total = session.pending_approvals_count ?? shown.length;
    if (total <= shown.length || !this.o.hub.isOnline(daemonId)) return shown;
    const requested = new Map<string, PendingApprovalInfo>();
    const resolved = new Set<string>();
    let after = 0;
    // Bounded: at most 20 pages of 5,000 events per reconcile.
    for (let page = 0; page < 20; page++) {
      const result = await this.o.hub
        .request(daemonId, { type: "session.events", session_id: session.id, after_seq: after, limit: 5000 })
        .catch(() => undefined);
      if (!result) return shown;
      for (const record of result.events) {
        const e = record.event;
        if (e.type === "approval_requested") {
          // Through the redactor as an action (DESIGN 6.1): `redacted` from a before and after
          // comparison, and a dropped event keeps its approval with empty args instead of losing it.
          const { action, reason, changed } = this.o.cache.redactAction(daemonId, session.id, e);
          requested.set(e.approval_id, {
            approval_id: e.approval_id,
            action,
            ...(e.args_truncated ? { args_truncated: true as const } : {}),
            action_digest: e.action_digest,
            ...(reason !== undefined ? { reason } : {}),
            requested_at: record.at,
            expires_at: e.expires_at,
            ...(changed ? { redacted: true } : {}),
          } as PendingApprovalInfo);
        } else if (e.type === "approval_resolved") resolved.add(e.approval_id);
      }
      if (!result.more || result.events.length === 0) break;
      after = result.events.at(-1)!.seq;
    }
    const open = [...requested.values()].filter((p) => !resolved.has(p.approval_id));
    // Entries the summary showed win: they are the daemon's current view (and may carry inline args).
    const byId = new Map(open.map((p) => [p.approval_id, p]));
    for (const p of shown) byId.set(p.approval_id, p);
    return [...byId.values()];
  }

  async #upsertDaemon(daemonId: string, session: SessionInfo, pending: PendingApprovalInfo): Promise<void> {
    const key = daemonKey(daemonId, pending.approval_id);
    if (this.#load(key)) return;
    if (this.#pendingCount(daemonId) >= MAX_PENDING_PER_DAEMON) {
      this.o.logger?.warn("inbox quota reached for a daemon; not showing more of its approvals", {
        daemon_id: daemonId,
      });
      return;
    }
    const record = this.o.registry.get(daemonId);
    const runner = this.o.hub.runners(daemonId).find((r) => r.name === session.runner);
    const truncated = pending.args_truncated === true;
    const item: InboxItem = {
      key,
      source: { kind: "daemon", id: daemonId, name: record?.label ?? record?.name ?? daemonId },
      approval_id: pending.approval_id,
      action: { ...pending.action },
      digest: pending.action_digest,
      // Args arrive already through the redactor; the digest is the daemon's over the real action.
      redacted: (pending as { redacted?: boolean }).redacted === true,
      hidden: { count: 0, paths: [] }, // located on save (withHidden)
      ...(pending.reason ? { reason: { text: pending.reason, from: "agent" as const } } : {}),
      tenant: session.tenant ?? null,
      session: { daemon_id: daemonId, session_id: session.id, ...(session.name ? { name: session.name } : {}) },
      requested_at: pending.requested_at,
      expires_at: pending.expires_at,
      // Edits replace the whole args: never offered over redacted ones (DESIGN 6.2).
      can_edit: runner?.capabilities.updated_input === true && (pending as { redacted?: boolean }).redacted !== true,
      status: "pending",
      answerable: !truncated,
      ...(truncated
        ? { blocked: { code: "loading" as const, message: "Loading the full action before it can be answered." } }
        : {}),
    };
    const stored: Stored = { item, internal: { seen_seq: session.last_seq } };
    this.#save(stored);
    if (truncated) await this.#loadFullAction(stored);
  }

  /** Large actions: fetch with `approval.get`, verify against `action_digest`, then make the item answerable. */
  async #loadFullAction(stored: Stored): Promise<void> {
    const { item } = stored;
    const daemonId = item.source.id;
    try {
      const full = await this.o.hub.approvalAction(daemonId, item.approval_id, item.digest);
      // Verified against the digest first, then redacted like everything else the daemon sends.
      const { action, changed } = this.o.cache.redactAction(daemonId, item.session?.session_id ?? "", {
        approval_id: item.approval_id,
        action: full,
        action_digest: item.digest,
        expires_at: item.expires_at,
        ...(item.reason ? { reason: item.reason.text } : {}),
      });
      const current = this.#load(item.key) ?? stored;
      current.item.action = {
        tool_name: action.tool_name,
        args: action.args,
        ...(action.call_id ? { call_id: action.call_id } : {}),
      };
      if (changed) {
        current.item.redacted = true;
        current.item.can_edit = false;
      }
      current.item.answerable = current.item.status === "pending";
      current.item.args_fetched = true;
      delete current.item.blocked;
      this.#save(current);
    } catch (error) {
      const current = this.#load(item.key) ?? stored;
      if (isConsoleError(error, "console.digest_mismatch")) {
        current.item.answerable = false;
        current.item.blocked = {
          code: "digest_mismatch",
          message: "The full action does not match its digest; it cannot be approved.",
        };
        this.#save(current);
      }
      // Offline or failing: stays "loading" and is retried on the next reconcile.
    }
  }

  /** An approval left `pending_approvals`: find how it was resolved in the session's events (wire 3.7). */
  async #resolveDaemon(daemonId: string, stored: Stored): Promise<void> {
    const { item } = stored;
    const sessionId = item.session!.session_id;
    let resolved = this.#findResolution(
      this.o.cache.read(daemonId, sessionId, { afterSeq: (stored.internal.seen_seq ?? 1) - 1, limit: 5000 }),
      item.approval_id,
    );
    if (!resolved && this.o.hub.isOnline(daemonId)) {
      let after = Math.max(0, (stored.internal.seen_seq ?? 1) - 1);
      for (let page = 0; page < 20 && !resolved; page++) {
        const result = await this.o.hub
          .request(daemonId, { type: "session.events", session_id: sessionId, after_seq: after, limit: 1000 })
          .catch(() => undefined);
        if (!result) break;
        resolved = this.#findResolution(result.events, item.approval_id);
        if (!result.more || result.events.length === 0) break;
        after = result.events.at(-1)!.seq;
      }
    }
    const current = this.#load(item.key) ?? stored;
    if (current.item.status !== "pending") return;
    if (resolved) {
      const r = resolved;
      current.item.status =
        r.decision === "allow"
          ? "approved"
          : r.resolved_by === "timeout"
            ? "expired"
            : r.resolved_by === "session_ended"
              ? "cancelled"
              : "denied";
      this.#decide(current.item, {
        answer: r.decision === "allow" ? "approve" : "deny",
        by: r.resolved_by,
        at: r.at,
        ...(r.actor ? { actor: r.actor } : {}),
      });
    } else current.item.status = "cancelled";
    current.item.answerable = false;
    this.#save(current);
  }

  #findResolution(events: readonly { seq: number; at: string; event: unknown }[], approvalId: string) {
    for (const record of events) {
      const event = record.event as {
        type?: string;
        approval_id?: string;
        decision?: string;
        resolved_by?: string;
        actor?: string;
      };
      if (event.type === "approval_resolved" && event.approval_id === approvalId)
        return { decision: event.decision!, resolved_by: event.resolved_by!, actor: event.actor, at: record.at };
    }
    return undefined;
  }

  // ---- HITL items (DESIGN 6.1) ---------------------------------------------------------------------------

  /** `approval.requested` from a gate's channel, already verified. `links` were dropped by the caller. */
  upsertHitl(source: HitlTarget, request: HitlApprovalRequest): InboxItem {
    const key = hitlKey(source.id, request.approval_id, request.approver);
    const existing = this.#load(key);
    if (existing) return withHidden(existing.item);
    const redacted = request.redacted === true;
    const item: InboxItem = {
      key,
      source: { kind: "hitl", id: source.id, name: source.name },
      approval_id: request.approval_id,
      approver: request.approver,
      action: { tool_name: request.tool, args: request.args, ...(request.call_id ? { call_id: request.call_id } : {}) },
      args_digest: request.args_digest,
      digest: request.digest,
      redacted,
      hidden: { count: 0, paths: [] }, // located on save (withHidden)
      ...(request.reason ? { reason: { text: request.reason, from: "policy" as const } } : {}),
      tenant: request.tenant,
      ...(request.requester ? { actor: request.requester } : {}),
      risk: request.risk,
      expires_at: request.expires_at,
      // The gate says whether its redact hook changed the args. Edits replace the whole args, so they are offered
      // only when the gate says explicitly that nothing was redacted (an older gate that omits it gets none).
      can_edit: request.edits && request.redacted === false,
      ...(request.answers.length > 0 && request.answers.length < 2
        ? { answers: request.answers.filter((a): a is "approve" | "deny" => a === "approve" || a === "deny") }
        : {}),
      status: "pending",
      answerable: source.reply_url !== undefined,
      ...(source.reply_url === undefined
        ? { blocked: { code: "no_reply_channel" as const, message: `Answer in ${source.name}: it has no reply URL.` } }
        : {}),
    };
    const stored: Stored = { item, internal: {} };
    this.#save(stored);
    return stored.item;
  }

  /** `approval.decided` from the gate: every item of that approval (one per approver) takes the final status. */
  decideHitl(sourceId: string, decided: HitlDecided): void {
    const rows = this.o.db.all<{ key: string }>(
      "SELECT key FROM inbox WHERE source_id = ? AND approval_id = ?",
      sourceId,
      decided.approval_id,
    );
    for (const { key } of rows) {
      const stored = this.#load(key)!;
      const status = statusFromHitl(decided.status);
      if (status === "pending") continue;
      stored.item.status = status;
      stored.item.answerable = false;
      if (decided.decided_by)
        this.#decide(stored.item, {
          answer: status === "approved" ? "approve" : "deny",
          by: decided.decided_by,
          at: decided.decided_at ?? isoNow(this.o.clock),
        });
      this.#save(stored);
    }
  }

  /** The status a gate pulls (the plain webhook path's stand-in, DESIGN 6.1). */
  hitlStatus(sourceId: string, approvalId: string): InboxItem[] {
    return this.o.db
      .all<{ item: string }>("SELECT item FROM inbox WHERE source_id = ? AND approval_id = ?", sourceId, approvalId)
      .map((r) => parseJson<Stored>(r.item).item);
  }

  // ---- status pull (DESIGN 6.1) -------------------------------------------------------------------------------

  /**
   * Read an approval's status from the gate (console channel, DESIGN 6.1): an Ed25519-signed GET to
   * `<reply_url>/approvals/<id>`, whose answer must be HMAC-signed with the delivery secret. Applies the status and
   * quorum progress to every item of that approval. Returns whether the gate answered.
   */
  async pullHitlStatus(sourceId: string, approvalId: string): Promise<boolean> {
    const source = await this.o.sources.hitl(sourceId);
    if (source?.protocol !== "console" || !source.reply_url) return false;
    const send = await this.#replyFetch(source).catch(() => undefined);
    if (!send) return false;
    const payload = statusRequestPayload(approvalId);
    const headers = await ed25519WebhookHeaders(
      (await this.o.reviewKey()).privateKey,
      this.o.ids.next("msg"),
      Math.floor(this.o.clock.now() / 1000),
      payload,
    );
    let response: Response;
    try {
      response = await send(`${source.reply_url}/approvals/${encodeURIComponent(approvalId)}`, {
        method: "GET",
        headers,
        redirect: "error",
      });
    } catch {
      return false;
    }
    if (!response.ok) return false;
    const text = await response.text();
    const check = await verifyStandardWebhook(source.secret, response.headers, text, this.o.clock.now());
    if (!check.ok) return false;
    let doc: { type?: string; data?: HitlStatusDoc };
    try {
      doc = JSON.parse(text) as typeof doc;
    } catch {
      return false;
    }
    if (doc.type !== "approval.status" || doc.data?.approval_id !== approvalId) return false;
    this.#applyStatus(sourceId, doc.data);
    return true;
  }

  #applyStatus(sourceId: string, data: HitlStatusDoc): void {
    const status = statusFromHitl(data.status);
    const requirements = Array.isArray(data.requirements) ? data.requirements : [];
    for (const { key } of this.o.db.all<{ key: string }>(
      "SELECT key FROM inbox WHERE source_id = ? AND approval_id = ?",
      sourceId,
      data.approval_id,
    )) {
      const stored = this.#load(key)!;
      if (stored.item.status !== "pending") continue;
      if (requirements.length > 0)
        stored.item.progress = {
          approvals: requirements.filter((r) => r.satisfied === true).length,
          required: requirements.length,
        };
      if (status !== "pending") {
        stored.item.status = status;
        stored.item.answerable = false;
        if (data.decided_by)
          this.#decide(stored.item, {
            answer: status === "approved" ? "approve" : "deny",
            by: data.decided_by,
            at: data.decided_at ?? isoNow(this.o.clock),
          });
      }
      this.#save(stored);
    }
  }

  /** Pull the status of every pending console-channel item: a missed `approval.decided` never leaves one wrong. */
  async sweepHitl(): Promise<void> {
    if (this.#closed) return;
    const rows = this.o.db.all<{ source_id: string; approval_id: string }>(
      "SELECT DISTINCT source_id, approval_id FROM inbox WHERE source_kind = 'hitl' AND status = 'pending'",
    );
    for (const row of rows) await this.pullHitlStatus(row.source_id, row.approval_id);
  }

  /**
   * The answers Console holds for an approval, as HITL's status `reviews` (the gate pulls them when a review POST
   * never arrived, DESIGN 6.1). Each keeps its outbox id, so the gate dedupes it against the POST it may also get.
   */
  heldReviews(sourceId: string, approvalId: string): Record<string, unknown>[] {
    const keys = this.o.db
      .all<{ key: string }>("SELECT key FROM inbox WHERE source_id = ? AND approval_id = ?", sourceId, approvalId)
      .map((r) => r.key);
    if (keys.length === 0) return [];
    return this.o.db
      .all<{ id: string; body: string }>(
        `SELECT id, body FROM outbox WHERE kind = 'hitl' AND item_key IN (${keys.map(() => "?").join(", ")}) ORDER BY created_at, id`,
        ...keys,
      )
      .map((row) => {
        const body = parseJson<{ type?: string; data?: Record<string, unknown> } & Record<string, unknown>>(row.body);
        return { id: row.id, ...(body.type === "approval.review" ? body.data : body) };
      });
  }

  // ---- answering (DESIGN 6.3) ----------------------------------------------------------------------------

  async answer(key: string, principal: Principal, input: AnswerInput): Promise<AnswerResult> {
    const stored = this.#load(key);
    if (!stored) throw new ConsoleError("console.not_found", "No such inbox item.");
    const { item } = stored;
    requireTenant(principal, item.tenant, "inbox item");
    if (item.source.kind === "daemon") {
      const record = this.o.registry.get(item.source.id);
      requireOnDaemon(principal, "approve", record?.role ?? "viewer");
    } else requireScope(principal, "approve");
    if (input.answer !== "approve" && input.answer !== "deny")
      throw new ConsoleError("console.invalid_request", "answer is approve or deny.");
    if (item.answers && !item.answers.includes(input.answer))
      throw new ConsoleError("console.invalid_request", `This approval takes only: ${item.answers.join(", ")}.`, {
        details: { answers: item.answers },
      });
    // A repeat of the same answer by the same principal returns the first one's outcome (DESIGN 3.7).
    const existing = this.o.db.get<OutboxRow>(
      "SELECT * FROM outbox WHERE item_key = ? AND principal = ? AND digest = ?",
      key,
      principal.by,
      input.digest,
    );
    if (existing && !(existing.state === "done" && RETRYABLE_REJECTIONS.has(this.#outcome(existing).error?.code ?? "")))
      return this.#outcome(existing);
    // A rejection the gate says is transient (the identity resolver was down) is not a decision: answer again.
    if (existing) this.o.db.run("DELETE FROM outbox WHERE id = ?", existing.id);
    if (this.#answeredSibling(item, principal))
      throw new ConsoleError(
        "console.not_answerable",
        "Already answered by you; another person must answer this one.",
        {
          details: { blocked: "answered_by_you" },
        },
      );
    if (input.digest !== item.digest)
      throw new ConsoleError("console.digest_mismatch", "This item changed since you opened it. Reload it.", {
        details: { digest: item.digest },
      });
    if (item.status !== "pending")
      throw new ConsoleError("console.not_answerable", `Already ${item.status}.`, {
        details: { status: item.status, ...(item.decision ? { decision: item.decision } : {}) },
      });
    if (!item.answerable)
      throw new ConsoleError("console.not_answerable", item.blocked?.message ?? "This item cannot be answered now.", {
        details: { blocked: item.blocked?.code },
      });
    // Approving what you cannot fully see needs an explicit acknowledgement (DESIGN 6.2): masked values are shown as
    // markers, never in plaintext, so the approver must accept approving without them.
    const view = withHidden(item);
    if (input.answer === "approve" && view.hidden.count > 0 && input.acknowledge_hidden !== true)
      throw new ConsoleError(
        "console.not_answerable",
        `${view.hidden.count} ${view.hidden.count === 1 ? "value is" : "values are"} hidden (${view.hidden.paths.slice(0, 5).join(", ")}). Approve with acknowledge_hidden: true to approve without seeing ${view.hidden.count === 1 ? "it" : "them"}.`,
        { details: { blocked: "hidden_unacknowledged", hidden: view.hidden, hidden_by: view.hidden_by } },
      );
    for (const [name, text] of [
      ["reason", input.reason],
      ["message", input.message],
    ] as const) {
      if (text !== undefined && (typeof text !== "string" || !isValidReason(text)))
        throw new ConsoleError("console.invalid_request", `${name} must be at most 2,000 characters, well formed.`);
    }
    if (input.edited_args !== undefined && (input.answer !== "approve" || !item.can_edit))
      throw new ConsoleError(
        "console.invalid_request",
        "Edits are allowed only on approve, when the item allows edits.",
      );
    if (item.source.kind === "daemon" && !this.o.hub.isOnline(item.source.id))
      throw new ConsoleError(
        "console.daemon_offline",
        `${item.source.name} is offline; the approval times out and denies at ${item.expires_at}.`,
        {
          details: { expires_at: item.expires_at },
        },
      );

    const id = this.o.ids.next("msg");
    const body =
      item.source.kind === "daemon"
        ? this.#daemonBody(item, principal, input)
        : this.#hitlBody(item, principal, input, (await this.o.sources.hitl(item.source.id))?.protocol ?? "webhook");
    let argsDigest: string;
    try {
      argsDigest = item.args_digest ?? jcsDigest(item.action.args);
    } catch {
      argsDigest = item.digest;
    }
    // The receipt validates its strings before anything is sent, so a throw can never follow an effect.
    await this.o.chain.append(
      id,
      defined({
        kind: "approval_response" as const,
        approval_id: item.approval_id,
        tenant: item.tenant ?? undefined,
        action: defined({ tool: item.action.tool_name, call_id: item.action.call_id, args_digest: argsDigest }),
        answer: input.answer,
        by: principal.by,
        reason: input.reason || undefined,
        source: `${item.source.kind}:${item.source.id}`,
        edited_args_digest: input.edited_args === undefined ? undefined : jcsDigest(input.edited_args),
      }),
    );
    this.o.db.run(
      `INSERT INTO outbox (id, item_key, principal, digest, kind, target, body, state, attempts, next_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      id,
      key,
      principal.by,
      input.digest,
      item.source.kind,
      item.source.id,
      body,
      this.o.clock.now(),
      item.expires_at,
      isoNow(this.o.clock),
    );
    item.delivery = { state: "sending" };
    this.#save(stored);
    await this.#send(id);
    return this.#outcome(this.#row(id)!);
  }

  #daemonBody(item: InboxItem, principal: Principal, input: AnswerInput): string {
    const record = this.o.registry.get(item.source.id);
    const actor = PeerName.safeParse(principal.by).success ? principal.by : `console:${principal.kind}`;
    // JSON drops the absent fields: what is stored is exactly what is sent, on every retry.
    return JSON.stringify({
      type: "approval.respond",
      approval_id: item.approval_id,
      decision: input.answer === "approve" ? "allow" : "deny",
      reason: input.reason || undefined,
      updated_input: input.edited_args,
      actor: record?.send_actor ? actor : undefined,
      action_digest: item.digest,
    });
  }

  /**
   * The review a gate receives. On the console channel (DESIGN 6.1) it is `{ type: "approval.review", data }` and its
   * `by` is the Console principal (the channel forces the `console:` namespace); on the plain webhook channel the
   * data alone.
   */
  #hitlBody(item: InboxItem, principal: Principal, input: AnswerInput, protocol: "console" | "webhook"): string {
    const data = {
      approval_id: item.approval_id,
      answer: input.answer,
      by: principal.by,
      digest: item.digest,
      reason: input.reason || undefined,
      message: input.answer === "deny" ? input.message || undefined : undefined,
      edited_args: input.edited_args,
    };
    return JSON.stringify(
      protocol === "console" ? { type: "approval.review", timestamp: isoNow(this.o.clock), data } : data,
    );
  }

  /**
   * Who answered through Console, and why: the outbox row whose answer matches the decision gives the person (the
   * Console user or token, `principal.by`) and the typed reason, so a decision recorded by the daemon as
   * `peer:<Console>` still says "approved by console:dana: Release checklist done".
   */
  #person(
    item: InboxItem,
    decision: NonNullable<InboxItem["decision"]>,
    delivered?: OutboxRow,
  ): { person: string; reason?: string } | undefined {
    // Only when Console's own answer decided it: the decider is Console's peer on that daemon, or a console: id.
    const consolePeer =
      item.source.kind === "daemon" ? `peer:${this.o.registry.get(item.source.id)?.peer_id ?? ""}` : undefined;
    if (!(decision.by.startsWith("console:") || decision.by === consolePeer)) return undefined;
    // And only an answer that was delivered and accepted: the row being finished now, or one finished before.
    const rows = delivered
      ? [delivered]
      : this.o.db
          .all<OutboxRow>(
            "SELECT * FROM outbox WHERE item_key = ? AND state = 'done' ORDER BY created_at DESC",
            item.key,
          )
          .filter((r) =>
            ["decided", "accepted"].includes(parseJsonOr<{ outcome?: string }>(r.result, {}).outcome ?? ""),
          );
    for (const row of rows) {
      // A decision by `console:A` names A only: someone else's queued answer never takes the credit.
      if (decision.by.startsWith("console:") && row.principal !== decision.by) continue;
      const sent = answerSent(row);
      if (sent?.answer === decision.answer)
        return { person: row.principal, ...(sent.reason ? { reason: sent.reason } : {}) };
    }
    return undefined;
  }

  #decide(item: InboxItem, decision: NonNullable<InboxItem["decision"]>, delivered?: OutboxRow): void {
    item.decision = { ...decision, ...this.#person(item, decision, delivered) };
  }

  #row(id: string): OutboxRow | undefined {
    return this.o.db.get<OutboxRow>("SELECT * FROM outbox WHERE id = ?", id);
  }

  #outcome(row: OutboxRow): AnswerResult {
    const item = this.#load(row.item_key)!.item;
    if (row.state === "pending") return { outcome: "sending", item };
    const result = row.result
      ? parseJson<{ outcome: AnswerResult["outcome"]; error?: { code: string; message: string } }>(row.result)
      : undefined;
    return {
      outcome: result?.outcome ?? (row.state === "failed" ? "failed" : "decided"),
      item,
      ...(result?.error ? { error: result.error } : {}),
    };
  }

  // ---- the outbox ----------------------------------------------------------------------------------------

  /** Send every due entry (optionally only one daemon's). Called on start, on reconnect, and by the timer. */
  async drain(target?: string): Promise<void> {
    if (this.#closed) return;
    const rows = this.o.db.all<{ id: string }>(
      `SELECT id FROM outbox WHERE state = 'pending' AND next_at <= ? ${target ? "AND target = ?" : ""} ORDER BY next_at`,
      ...(target ? [Number.MAX_SAFE_INTEGER, target] : [this.o.clock.now()]),
    );
    for (const { id } of rows) await this.#send(id);
    this.#arm();
  }

  #arm(): void {
    const next = this.o.db.get<{ at: number | null }>(
      "SELECT MIN(next_at) AS at FROM outbox WHERE state = 'pending'",
    )?.at;
    if (next == null) return;
    if (this.#timer && next >= this.#timerAt) return;
    if (this.#timer) this.o.clock.clearTimeout(this.#timer);
    this.#timerAt = next;
    this.#timer = this.o.clock.setTimeout(
      () => {
        this.#timer = undefined;
        this.#timerAt = Number.POSITIVE_INFINITY;
        void this.drain();
      },
      Math.max(0, next - this.o.clock.now()),
    );
  }

  async #send(id: string): Promise<void> {
    if (this.#sending.has(id)) return;
    this.#sending.add(id);
    try {
      const row = this.#row(id);
      if (row?.state !== "pending") return;
      // Expiry is the source's clock: correct a daemon's by its measured skew (DESIGN 4.6).
      const sourceNow = this.o.clock.now() + (row.kind === "daemon" ? this.o.hub.skew(row.target) : 0);
      if (Date.parse(row.expires_at) <= sourceNow)
        return this.#undelivered(row, {
          code: "console.source_unreachable",
          message: "Not delivered before the approval expired.",
        });
      this.o.db.run("UPDATE outbox SET attempts = attempts + 1 WHERE id = ?", id);
      if (row.kind === "daemon") await this.#sendDaemon(row);
      else await this.#sendHitl(row);
    } finally {
      this.#sending.delete(id);
    }
  }

  #retry(row: OutboxRow, error: { code: string; message: string }): void {
    const delay = backoff(row.attempts, { baseMs: 1000, capMs: 60_000, random: this.o.random ?? Math.random });
    this.o.db.run(
      "UPDATE outbox SET next_at = ?, last_error = ? WHERE id = ?",
      this.o.clock.now() + delay,
      json(error),
      row.id,
    );
    this.#arm();
  }

  #finish(row: OutboxRow, outcome: AnswerResult["outcome"], error?: { code: string; message: string }): void {
    this.o.db.run(
      "UPDATE outbox SET state = ?, result = ? WHERE id = ?",
      outcome === "failed" ? "failed" : "done",
      json({ outcome, ...(error ? { error } : {}) }),
      row.id,
    );
  }

  async #decidedReceipt(row: OutboxRow, item: InboxItem, fields: { status: string; by?: string; code?: string }) {
    await this.o.chain.append(
      `${row.id}:decided`,
      defined({
        kind: "approval_decided" as const,
        approval_id: item.approval_id,
        tenant: item.tenant ?? undefined,
        status: fields.status,
        by: fields.by,
        code: fields.code,
        source: `${item.source.kind}:${item.source.id}`,
      }),
    );
  }

  async #sendDaemon(row: OutboxRow): Promise<void> {
    const stored = this.#load(row.item_key)!;
    const { item } = stored;
    const body = parseJson<RequestBody<"approval.respond">>(row.body);
    try {
      const result = await this.o.hub.request(row.target, body);
      item.status = result.decision === "allow" ? "approved" : "denied";
      this.#decide(
        item,
        {
          answer: result.decision === "allow" ? "approve" : "deny",
          by: result.resolved_by,
          at: isoNow(this.o.clock),
        },
        row,
      );
      item.answerable = false;
      delete item.delivery;
      this.#save(stored);
      this.#finish(row, "decided");
      await this.#decidedReceipt(row, item, { status: item.status, by: result.resolved_by });
    } catch (error) {
      if (isConsoleError(error, "console.daemon_offline")) return this.#retry(row, error.toJSON());
      const daemon = (isConsoleError(error)
        ? (error.details?.daemon as { code: string; message: string; details?: Record<string, unknown> } | undefined)
        : undefined) ?? {
        code: "console.internal",
        message: String(error),
      };
      await this.#daemonRefusal(row, stored, daemon);
    }
  }

  async #daemonRefusal(
    row: OutboxRow,
    stored: Stored,
    error: { code: string; message: string; details?: Record<string, unknown> },
  ) {
    const { item } = stored;
    const shape = { code: error.code, message: error.message };
    switch (error.code) {
      case "daemon.approval_already_resolved": {
        const decision = error.details?.decision === "allow" ? "approve" : "deny";
        const by = String(error.details?.resolved_by ?? "unknown");
        item.status =
          by === "timeout"
            ? "expired"
            : by === "session_ended"
              ? "cancelled"
              : decision === "approve"
                ? "approved"
                : "denied";
        this.#decide(item, { answer: decision, by, at: isoNow(this.o.clock) });
        item.answerable = false;
        delete item.delivery;
        this.#save(stored);
        this.#finish(row, "conflict", shape);
        return this.#decidedReceipt(row, item, { status: item.status, by, code: error.code });
      }
      case "daemon.approval_action_mismatch": {
        // Should not happen for one approval id. The approval stays open: refetch, show the action, ask again.
        item.delivery = { state: "failed", error: shape };
        item.answerable = false;
        item.blocked = { code: "action_changed", message: "The action changed since it was shown. Review it again." };
        this.#save(stored);
        this.#finish(row, "rejected", shape);
        await this.#decidedReceipt(row, item, { status: "pending", code: error.code });
        void this.#loadFullAction(stored);
        return;
      }
      case "daemon.session_ended":
      case "daemon.approval_not_found": {
        item.status = "cancelled";
        item.answerable = false;
        item.delivery = { state: "failed", error: shape };
        this.#save(stored);
        this.#finish(row, "rejected", shape);
        return this.#decidedReceipt(row, item, { status: "cancelled", code: error.code });
      }
      default: {
        item.delivery = { state: "failed", error: shape };
        this.#save(stored);
        this.#finish(row, "rejected", shape);
        return this.#decidedReceipt(row, item, { status: item.status, code: error.code });
      }
    }
  }

  #replyCheck(source: HitlTarget): ReplyTargetOptions {
    return { allowPrivate: source.allow_private === true, ...(this.o.lookup ? { lookup: this.o.lookup } : {}) };
  }

  /**
   * How to reach a gate. By default a fetch pinned to the address it checked (resolved once per send, no DNS
   * rebinding). An injected fetch (tests, hosts) cannot be pinned, so its target is checked just before the send.
   */
  async #replyFetch(source: HitlTarget): Promise<typeof fetch> {
    if (!this.o.fetch) return pinnedReplyFetch(this.#replyCheck(source));
    await assertReplyTarget(source.reply_url!, this.#replyCheck(source));
    return this.o.fetch;
  }

  async #sendHitl(row: OutboxRow): Promise<void> {
    const stored = this.#load(row.item_key)!;
    const { item } = stored;
    const source = await this.o.sources.hitl(row.target);
    if (!source?.reply_url)
      return this.#undelivered(row, { code: "console.source_unreachable", message: "The source has no reply URL." });
    // Checked again on every attempt, at the address actually dialed: the name may resolve elsewhere now.
    let send: typeof fetch;
    try {
      send = await this.#replyFetch(source);
    } catch (error) {
      return this.#undelivered(row, { code: (error as ConsoleError).code, message: (error as Error).message });
    }
    // Same body bytes and the same message id on every attempt: the gate dedupes by `webhook-id`. The signature is
    // made fresh per attempt because it covers the timestamp, which must sit inside the 5 minute window.
    // On the console channel Console signs with its Ed25519 review key, which the gate cannot forge (DESIGN 6.1).
    const nowS = Math.floor(this.o.clock.now() / 1000);
    const headers =
      source.protocol === "console"
        ? await ed25519WebhookHeaders((await this.o.reviewKey()).privateKey, row.id, nowS, row.body)
        : await standardWebhookHeaders(source.secret, row.id, nowS, row.body);
    let response: Response;
    try {
      response = await send(source.reply_url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: row.body,
        redirect: "error",
      });
    } catch (error) {
      // A forbidden address is final; anything else (no answer, a name that does not resolve) is retried.
      if (isConsoleError(error, "console.invalid_request"))
        return this.#undelivered(row, { code: error.code, message: error.message });
      return this.#retry(row, {
        code: "console.source_unreachable",
        message: String((error as Error).message ?? error),
      });
    }
    if (response.status === 413)
      return this.#hitlRejected(row, stored, {
        code: "hitl.too_large",
        message: "The gate refused the answer as too large.",
      });
    if (response.status === 404)
      return this.#hitlRejected(row, stored, {
        code: "hitl.not_found",
        message: "The gate does not know this approval.",
      });
    // 422: the gate refused this answer as sent (an edit that still carries a redaction marker). Final for this
    // answer, and the approval stays pending at the gate: a person can answer again without the edit.
    if (response.status === 422) {
      const refused = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
      return this.#hitlRejected(row, stored, {
        code: typeof refused.code === "string" ? refused.code : "hitl.rejected",
        message: typeof refused.message === "string" ? refused.message : "The gate refused the answer.",
      });
    }
    if (!response.ok)
      return this.#retry(row, { code: "console.source_unreachable", message: `The gate answered ${response.status}.` });
    let reply: { status?: string; approval_status?: string; code?: string };
    try {
      reply = (await response.json()) as typeof reply;
    } catch {
      return this.#retry(row, { code: "console.source_unreachable", message: "The gate's reply was not JSON." });
    }
    const approvalStatus = statusFromHitl(reply.approval_status ?? "pending");
    if (reply.status === "accepted" || reply.status === "duplicate") {
      delete item.delivery;
      if (approvalStatus !== "pending") {
        item.status = approvalStatus;
        item.answerable = false;
        this.#decide(
          item,
          {
            answer: approvalStatus === "approved" ? "approve" : "deny",
            by: row.principal,
            at: isoNow(this.o.clock),
          },
          row,
        );
      }
      this.#save(stored);
      this.#finish(row, approvalStatus === "pending" ? "accepted" : "decided");
      if (approvalStatus !== "pending")
        await this.#decidedReceipt(row, item, { status: approvalStatus, by: row.principal });
      return;
    }
    if (reply.status === "conflict") {
      delete item.delivery;
      if (approvalStatus !== "pending") {
        item.status = approvalStatus;
        item.answerable = false;
      }
      this.#save(stored);
      this.#finish(row, "conflict", { code: reply.code ?? "hitl.conflict", message: "Already decided." });
      return this.#decidedReceipt(row, item, { status: approvalStatus, code: reply.code ?? "hitl.conflict" });
    }
    return this.#hitlRejected(
      row,
      stored,
      { code: reply.code ?? "hitl.rejected", message: "The gate refused the answer." },
      approvalStatus,
    );
  }

  async #hitlRejected(row: OutboxRow, stored: Stored, error: { code: string; message: string }, status?: InboxStatus) {
    const { item } = stored;
    error = { code: error.code, message: REJECTION_MESSAGES[error.code] ?? error.message };
    item.delivery = { state: "failed", error };
    if (status && status !== "pending") {
      item.status = status;
      item.answerable = false;
    }
    this.#save(stored);
    this.#finish(row, "rejected", error);
    await this.#decidedReceipt(row, item, { status: item.status, code: error.code });
  }

  /** Never delivered before expiry: `answer_undelivered` in the chain; nothing is assumed approved (DESIGN 6.3). */
  async #undelivered(row: OutboxRow, error: { code: string; message: string }): Promise<void> {
    const stored = this.#load(row.item_key)!;
    stored.item.delivery = { state: "failed", error };
    this.#save(stored);
    this.#finish(row, "failed", error);
    await this.o.chain.append(`${row.id}:undelivered`, {
      kind: "operator_action",
      action: "answer_undelivered",
      approval_id: stored.item.approval_id,
      ...(stored.item.tenant ? { tenant: stored.item.tenant } : {}),
      source: `${stored.item.source.kind}:${stored.item.source.id}`,
      code: error.code,
      by: row.principal,
    });
  }

  /** Pending items whose `expires_at` passed show as expired; the source's own timeout denies (fail closed). */
  expireDue(): void {
    const now = isoAt(this.o.clock.now());
    for (const { key } of this.o.db.all<{ key: string }>(
      "SELECT key FROM inbox WHERE status = 'pending' AND expires_at <= ?",
      now,
    )) {
      const stored = this.#load(key)!;
      stored.item.status = "expired";
      stored.item.answerable = false;
      this.#save(stored);
    }
  }

  /** Retention (DESIGN 3.3): items resolved before `beforeIso`, with their finished outbox rows. */
  prune(beforeIso: string): number {
    const n = this.o.db.run("DELETE FROM inbox WHERE resolved_at IS NOT NULL AND resolved_at < ?", beforeIso).changes;
    if (n > 0) this.o.db.run("DELETE FROM outbox WHERE state = 'done' AND item_key NOT IN (SELECT key FROM inbox)");
    return n;
  }

  /** Pull HITL status every minute (DESIGN 6.1): a missed `approval.decided` never leaves an item wrong for long. */
  #armSweep(): void {
    if (this.#closed) return;
    this.#sweep = this.o.clock.setTimeout(() => {
      void this.sweepHitl()
        .catch(() => {})
        .finally(() => this.#armSweep());
    }, SWEEP_MS);
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) this.o.clock.clearTimeout(this.#timer);
    if (this.#sweep) this.o.clock.clearTimeout(this.#sweep);
    this.#sweep = undefined;
  }
}

/**
 * An item with its hidden values located (DESIGN 6.2). Daemon items are masked by Console; HITL items by the gate. A
 * redaction that left no marker (a hook that dropped or rewrote the args) hides the args as a whole.
 */
function withHidden(item: InboxItem): InboxItem {
  const { hidden, hidden_by } = hiddenOf(
    item.action.args,
    item.source.kind === "hitl" ? "gate" : "console",
    item.redacted === true,
  );
  const { hidden_by: _old, ...rest } = item;
  return { ...rest, redacted: hidden.count > 0, hidden, ...(hidden_by ? { hidden_by } : {}) };
}
