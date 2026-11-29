/**
 * One pending approval from any source (DESIGN 6.2). Plain data on the server and over the API; the client adds
 * `approve()` and `deny()`. Status is the decision; `delivery` is a separate concern, so a failed send never looks
 * like a decision.
 */
export type InboxStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface InboxItem {
  /** Opaque and URL-safe: built from source, approval id and (HITL) approver. */
  key: string;
  source: { kind: "daemon" | "hitl"; id: string; name: string };
  approval_id: string;
  /** HITL: which requirement this delivery is for (one delivery per approver). */
  approver?: string;
  /** The wire's Action shape. Untrusted: render as text, never as HTML. */
  action: { tool_name: string; args: unknown; call_id?: string };
  /** HITL: the request's args digest, copied, never recomputed over redacted args. */
  args_digest?: string;
  /** What an answer binds to: the HITL action digest, or the daemon's `action_digest`. */
  digest: string;
  /** Some args are hidden: by the gate's redaction (HITL), or by Console's credential masking (daemon). */
  redacted: boolean;
  /**
   * The masked values: how many, and where (core's `formatPath`, relative to `action.args`: `token`,
   * `headers[0].value`; `args` when the args themselves are hidden). The same view goes to everyone. Approving an item
   * with `count > 0` needs `acknowledge_hidden: true`.
   */
  hidden: { count: number; paths: string[] };
  /** Who hid them, when `hidden.count > 0`: the gate's markers, Console's masking, or both. */
  hidden_by?: "gate" | "console" | "both";
  /** Policy text, or text the agent wrote. They are shown differently. */
  reason?: { text: string; from: "policy" | "agent" };
  tenant: string | null;
  /** HITL `Action.actor` id (the requester). */
  actor?: string;
  risk?: number;
  session?: { daemon_id: string; session_id: string; name?: string };
  requested_at?: string;
  expires_at: string;
  can_edit: boolean;
  /** The answers this item takes; absent means both. A HITL approver may be offered only one (hitl `answers`). */
  answers?: ("approve" | "deny")[];
  status: InboxStatus;
  /** HITL quorum, when known. */
  progress?: { approvals: number; required: number };
  delivery?: { state: "sending" | "failed"; error?: { code: string; message: string } };
  /** Who decided, wherever they did. `by` is what the source recorded; `actor` is a claim echoed by the daemon. */
  decision?: {
    answer: "approve" | "deny";
    by: string;
    at: string;
    actor?: string;
    /** The Console user or token whose answer decided it (`console:dana`, `console:token:<name>`), when it came through Console. */
    person?: string;
    /** The reason that person typed. */
    reason?: string;
  };
  /**
   * Whether Console can answer it now, and why not: the full action is still loading (`loading`), failed its
   * digest check (`digest_mismatch`), the source cannot take answers from Console (`no_reply_channel`).
   */
  answerable: boolean;
  blocked?: {
    /** `answered_by_you`: this principal already answered another approver's delivery of the same HITL approval. */
    code: "loading" | "digest_mismatch" | "no_reply_channel" | "action_changed" | "answered_by_you";
    message: string;
  };
  /** The args shown were truncated by the daemon and replaced by the verified full action. */
  args_fetched?: boolean;
}

/** What answering an item returned. */
export interface AnswerResult {
  /**
   * `decided`: the source confirmed a decision. `accepted`: the source took the answer but has not decided (quorum).
   * `sending`: queued, will retry. `conflict`: someone else decided first. `rejected`: the source refused the answer.
   * `failed`: never delivered before expiry.
   */
  outcome: "decided" | "accepted" | "sending" | "conflict" | "rejected" | "failed";
  item: InboxItem;
  error?: { code: string; message: string };
}

export interface AnswerInput {
  answer: "approve" | "deny";
  /** The digest of what the person saw; the client fills it from the item. */
  digest: string;
  reason?: string;
  /** HITL: returned to the model on deny. */
  message?: string;
  /** Replaces the args on approve, only when `can_edit`. */
  edited_args?: unknown;
  /** Approve although `hidden.count > 0`: the approver accepts not seeing those values. */
  acknowledge_hidden?: boolean;
}
