import { randomBytes } from "node:crypto";
import type {
  Action,
  EventRecord,
  PendingApprovalInfo,
  SessionEventInit,
  SessionInfo,
} from "@viewportai/daemon/protocol";
import type { Clock } from "../clock.js";
import { type Database, json, parseJson } from "../store/db.js";
import { utf8Length } from "../util/encoding.js";
import { maskArgs } from "./mask.js";
import { Presence, type PresenceState, type SeqRange } from "./presence.js";
import { redactSecrets } from "./redact.js";

/**
 * A hook that runs on every event before Console caches or forwards it (DESIGN 3.3). Return the
 * event (changed or not); returning `null` keeps the seq as held but stores and forwards nothing.
 */
export type Redactor = (
  event: SessionEventInit,
  context: { daemon_id: string; session_id: string; seq: number },
) => SessionEventInit | null;

export interface EventCacheOptions {
  /** `false` keeps no `output` events: they are read live from the daemon (DESIGN 3.3). Default true. */
  output?: boolean;
  /** Runs after the built-in secret redaction. `false` turns the built-in one off too. */
  redact?: Redactor | false;
  /** Per-session cap on cached `output` bytes. Default 50 MB. */
  maxOutputBytesPerSession?: number;
  /** Per-daemon cap on cached event bytes. Default 500 MB. */
  maxBytesPerDaemon?: number;
  /** Per-daemon write rate: events per second, with a burst. Default 2,000/s, burst 20,000. */
  writeRate?: { perSecond: number; burst: number };
  /** Key for approval-arg markers (`[redacted hmac:...]`). Default: random per process. */
  maskKey?: string;
}

export interface CacheCursor {
  contiguous_through: number;
  holes: SeqRange[];
  latest_seq: number;
  compacted: number;
  /** Output events past the cap (or all, with `output: false`) are held as seen but not stored. */
  output_cached: boolean;
}

/** Why a daemon's events are no longer cached (DESIGN 3.3 quotas). */
export type QuotaState = { over: false } | { over: true; reason: "bytes" | "rate" };

interface Bucket {
  tokens: number;
  at: number;
}

/**
 * The event cache (DESIGN 5.1): keyed by `(daemon_id, session_id, seq)`, insert if absent, with each session's
 * presence (held ranges, compacted ranges, newest known seq) persisted so cursors survive a restart (3.7).
 */
export class EventCache {
  readonly #presence = new Map<string, Presence>();
  readonly #buckets = new Map<string, Bucket>();
  readonly #quota = new Map<string, QuotaState>();
  readonly #options: Required<Omit<EventCacheOptions, "redact" | "maskKey">> & { redact: Redactor | false | undefined };
  readonly #maskKey: string;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    options: EventCacheOptions = {},
  ) {
    this.#options = {
      output: options.output ?? true,
      redact: options.redact,
      maxOutputBytesPerSession: options.maxOutputBytesPerSession ?? 50 * 1024 * 1024,
      maxBytesPerDaemon: options.maxBytesPerDaemon ?? 500 * 1024 * 1024,
      writeRate: options.writeRate ?? { perSecond: 2000, burst: 20_000 },
    };
    this.#maskKey = options.maskKey ?? randomBytes(32).toString("hex");
  }

  #key(daemonId: string, sessionId: string): string {
    return `${daemonId}\u0000${sessionId}`;
  }

  presence(daemonId: string, sessionId: string): Presence {
    const key = this.#key(daemonId, sessionId);
    let presence = this.#presence.get(key);
    if (!presence) {
      const row = this.db.get<{ present: string; compacted: string; latest_seq: number }>(
        "SELECT present, compacted, latest_seq FROM event_cursors WHERE daemon_id = ? AND session_id = ?",
        daemonId,
        sessionId,
      );
      presence = new Presence(
        row
          ? {
              present: parseJson<SeqRange[]>(row.present),
              compacted: parseJson<SeqRange[]>(row.compacted),
              latest: row.latest_seq,
            }
          : {},
      );
      this.#presence.set(key, presence);
    }
    return presence;
  }

  #save(daemonId: string, sessionId: string, presence: Presence, outputBytes = 0): void {
    const state: PresenceState = presence.toJSON();
    this.db.run(
      `INSERT INTO event_cursors (daemon_id, session_id, present, compacted, latest_seq, output_bytes)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (daemon_id, session_id) DO UPDATE SET present = excluded.present, compacted = excluded.compacted,
         latest_seq = excluded.latest_seq, output_bytes = event_cursors.output_bytes + ?`,
      daemonId,
      sessionId,
      json(state.present),
      json(state.compacted),
      state.latest,
      outputBytes,
      outputBytes,
    );
  }

  /** The newest seq the daemon reported for the session (`last_seq`, `latest_seq`). Holes are computed up to it. */
  observe(daemonId: string, sessionId: string, latestSeq: number): void {
    const presence = this.presence(daemonId, sessionId);
    if (latestSeq <= presence.latest) return;
    presence.observe(latestSeq);
    this.#save(daemonId, sessionId, presence);
  }

  /** The daemon compacted these seqs (wire 3.5): a permanent gap the UI labels, never fetched. */
  compact(daemonId: string, sessionId: string, from: number, to: number): void {
    const presence = this.presence(daemonId, sessionId);
    presence.compact(from, to);
    this.#save(daemonId, sessionId, presence);
  }

  quota(daemonId: string): QuotaState {
    return this.#quota.get(daemonId) ?? { over: false };
  }

  #takeToken(daemonId: string): boolean {
    const { perSecond, burst } = this.#options.writeRate;
    const now = this.clock.now();
    const bucket = this.#buckets.get(daemonId) ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * perSecond);
    bucket.at = now;
    this.#buckets.set(daemonId, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** Cached bytes per daemon: summed once from the table, then kept current in memory. */
  readonly #bytes = new Map<string, number>();
  #daemonBytes(daemonId: string): number {
    let n = this.#bytes.get(daemonId);
    if (n === undefined) {
      n = this.db.get<{ n: number }>(
        "SELECT COALESCE(SUM(bytes), 0) AS n FROM events WHERE daemon_id = ?",
        daemonId,
      )!.n;
      this.#bytes.set(daemonId, n);
    }
    return n;
  }

  #outputBytes(daemonId: string, sessionId: string): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT output_bytes AS n FROM event_cursors WHERE daemon_id = ? AND session_id = ?",
        daemonId,
        sessionId,
      )?.n ?? 0
    );
  }

  /**
   * The redactor every daemon event passes before Console caches, forwards or returns it, on every path: cached,
   * live, and read through from the daemon. `null`: the hook dropped it.
   */
  redact(daemonId: string, record: EventRecord): EventRecord | null {
    const event = this.#redact(daemonId, record);
    return event === null ? null : { ...record, event };
  }

  /**
   * An approval's action through the same redactor as its `approval_requested` event, so a value
   * redacted in the event is redacted in `SessionInfo`, the inbox item and the trajectory too. The digest stays the
   * daemon's, over the real action: binding is unchanged. `changed` says the args differ from what the daemon sent.
   */
  redactAction(
    daemonId: string,
    sessionId: string,
    pending: Pick<PendingApprovalInfo, "approval_id" | "action" | "action_digest" | "expires_at" | "reason">,
  ): { action: Action; reason?: string; changed: boolean } {
    const event = this.#redact(daemonId, {
      session_id: sessionId,
      seq: 0,
      at: pending.expires_at,
      event: {
        type: "approval_requested",
        approval_id: pending.approval_id,
        action: pending.action,
        action_digest: pending.action_digest,
        expires_at: pending.expires_at,
        ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
      },
    } as EventRecord);
    // A hook that drops the event drops the args and reason too, never the approval: it
    // stays answerable, at least to deny. One that changes the event's type keeps the built-in redaction.
    const kept =
      event === null
        ? { action: { ...pending.action, args: {} } }
        : event.type === "approval_requested"
          ? { action: event.action, ...(event.reason !== undefined ? { reason: event.reason } : {}) }
          : {
              action: {
                ...pending.action,
                args: maskArgs(pending.action.args, this.#maskKey) as Record<string, unknown>,
              },
              ...(pending.reason !== undefined ? { reason: redactSecrets(pending.reason) } : {}),
            };
    const changed =
      event === null ||
      JSON.stringify(kept.action) !== JSON.stringify(pending.action) ||
      kept.reason !== pending.reason;
    return { ...kept, changed };
  }

  /** A `SessionInfo` with every daemon-supplied payload redacted: approval args, attributes, the error message. */
  redactSession(daemonId: string, info: SessionInfo): SessionInfo {
    if (this.#options.redact === false) return info;
    return {
      ...info,
      pending_approvals: info.pending_approvals.map((p) => {
        const { action, reason, changed } = this.redactAction(daemonId, info.id, p);
        if (!changed) return p;
        const { reason: _raw, ...rest } = p;
        return { ...rest, action, ...(reason !== undefined ? { reason } : {}), redacted: true };
      }),
      ...(info.attributes ? { attributes: redactSecrets(info.attributes) } : {}),
      ...(info.error ? { error: redactSecrets(info.error) } : {}),
    };
  }

  /**
   * The built-in redaction. An approval's args are masked the HITL way (whole credential values only, never free text
   * around them: `authorization=x;curl ... | sh` stays fully visible); everything else gets the text patterns.
   */
  #builtIn(event: SessionEventInit): SessionEventInit {
    if (event.type !== "approval_requested") return redactSecrets(event);
    return {
      ...event,
      action: { ...event.action, args: maskArgs(event.action.args, this.#maskKey) },
      ...(event.reason !== undefined ? { reason: redactSecrets(event.reason) } : {}),
    } as SessionEventInit;
  }

  #redact(daemonId: string, record: EventRecord): SessionEventInit | null {
    if (this.#options.redact === false) return record.event;
    const builtIn = this.#builtIn(record.event);
    const hook = this.#options.redact;
    return hook ? hook(builtIn, { daemon_id: daemonId, session_id: record.session_id, seq: record.seq }) : builtIn;
  }

  /**
   * Take events from the daemon. Each one absent by presence is redacted, cached (within quotas and the output
   * policy) and returned for live fan-out; seqs already held are dropped (wire 3.5 exactly-once). Rate-limited
   * events are returned for fan-out but not marked held, so a later gap fill fetches them again.
   */
  ingest(daemonId: string, records: readonly EventRecord[]): EventRecord[] {
    const fresh: EventRecord[] = [];
    if (records.length === 0) return fresh;
    this.db.tx(() => {
      for (const record of records) {
        const presence = this.presence(daemonId, record.session_id);
        if (presence.has(record.seq)) continue;
        if (!this.#takeToken(daemonId)) {
          this.#quota.set(daemonId, { over: true, reason: "rate" });
          const event = this.#redact(daemonId, record);
          if (event) fresh.push({ ...record, event });
          continue;
        }
        const event = this.#redact(daemonId, record);
        presence.add(record.seq);
        if (event === null) {
          this.#save(daemonId, record.session_id, presence);
          continue;
        }
        const out: EventRecord = { ...record, event };
        fresh.push(out);
        const body = json(event);
        const bytes = utf8Length(body);
        const isOutput = event.type === "output";
        const keep =
          (!isOutput ||
            (this.#options.output &&
              this.#outputBytes(daemonId, record.session_id) + bytes <= this.#options.maxOutputBytesPerSession)) &&
          !this.quota(daemonId).over;
        if (keep && this.#daemonBytes(daemonId) + bytes > this.#options.maxBytesPerDaemon) {
          this.#quota.set(daemonId, { over: true, reason: "bytes" });
        } else if (keep) {
          this.db.run(
            "INSERT OR IGNORE INTO events (daemon_id, session_id, seq, at, type, body, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)",
            daemonId,
            record.session_id,
            record.seq,
            record.at,
            event.type,
            body,
            bytes,
          );
          this.#bytes.set(daemonId, this.#daemonBytes(daemonId) + bytes);
        }
        this.#save(daemonId, record.session_id, presence, keep && isOutput ? bytes : 0);
      }
    });
    return fresh;
  }

  /** Cached events with `seq > afterSeq`, in seq order. */
  read(daemonId: string, sessionId: string, options: { afterSeq?: number; limit?: number } = {}): EventRecord[] {
    return this.db
      .all<{ seq: number; at: string; body: string }>(
        "SELECT seq, at, body FROM events WHERE daemon_id = ? AND session_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        daemonId,
        sessionId,
        options.afterSeq ?? 0,
        options.limit ?? 500,
      )
      .map((row) => ({
        session_id: sessionId,
        seq: row.seq,
        at: row.at,
        event: parseJson<SessionEventInit>(row.body),
      }));
  }

  cursor(daemonId: string, sessionId: string): CacheCursor {
    const presence = this.presence(daemonId, sessionId);
    return {
      contiguous_through: presence.contiguousThrough,
      holes: presence.holes(),
      latest_seq: presence.latest,
      compacted: presence.compactedCount,
      output_cached:
        this.#options.output && this.#outputBytes(daemonId, sessionId) < this.#options.maxOutputBytesPerSession,
    };
  }

  /** Whether `output` events of this session may be missing from the cache even though they are held. */
  get cachesOutput(): boolean {
    return this.#options.output;
  }

  forgetSession(daemonId: string, sessionId: string): void {
    this.db.run("DELETE FROM events WHERE daemon_id = ? AND session_id = ?", daemonId, sessionId);
    this.db.run("DELETE FROM event_cursors WHERE daemon_id = ? AND session_id = ?", daemonId, sessionId);
    this.#bytes.delete(daemonId);
    this.#presence.delete(this.#key(daemonId, sessionId));
  }

  forgetDaemon(daemonId: string): void {
    this.db.run("DELETE FROM events WHERE daemon_id = ?", daemonId);
    this.db.run("DELETE FROM event_cursors WHERE daemon_id = ?", daemonId);
    for (const key of [...this.#presence.keys()]) if (key.startsWith(`${daemonId}\u0000`)) this.#presence.delete(key);
    this.#quota.delete(daemonId);
    this.#bytes.delete(daemonId);
  }
}
