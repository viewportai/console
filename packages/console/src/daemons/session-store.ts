import type { SessionInfo, Status } from "@viewportai/daemon/protocol";
import { type Database, json, parseJson, type SqlValue } from "../store/db.js";

/** A daemon session as Console shows it: the wire's `SessionInfo` plus which daemon it lives on. */
export type SessionView = SessionInfo & { daemon_id: string };

export interface SessionQuery {
  daemon_id?: string;
  status?: Status[];
  tenant?: string;
  /** Tenant scope of the principal: `null` sees everything, a list sees only those tenants (DESIGN 3.6). */
  scope: readonly string[] | null;
  /** Only sessions created before this one (a `session_id`). */
  before?: string;
  limit?: number;
  pending_approvals?: boolean;
}

/** Appends a tenant scope to a WHERE clause (records with no tenant are visible only to unscoped principals). */
export function scopeClause(column: string, scope: readonly string[] | null, params: SqlValue[]): string {
  if (scope === null) return "1";
  if (scope.length === 0) return "0";
  params.push(...scope);
  return `${column} IN (${scope.map(() => "?").join(", ")})`;
}

/** The `sessions` table (DESIGN 3.3): the latest `SessionInfo` per `(daemon_id, session_id)`. */
export class SessionStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => string,
  ) {}

  /**
   * Apply a `SessionInfo` only when its `last_seq` is not lower than the stored one, so a late `sessions.list`
   * page never undoes a newer push (wire 3.6; on a tie the later copy wins). Returns whether it was applied.
   */
  apply(daemonId: string, info: SessionInfo): boolean {
    // A session retention removed stays removed: the daemon still lists it, Console does not take it back.
    if (this.db.get("SELECT 1 AS x FROM pruned_sessions WHERE daemon_id = ? AND session_id = ?", daemonId, info.id))
      return false;
    const now = this.now();
    const result = this.db.run(
      `INSERT INTO sessions (daemon_id, session_id, info, last_seq, status, tenant, created_at, ended_at, updated_at, ended_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (daemon_id, session_id) DO UPDATE SET info = excluded.info, last_seq = excluded.last_seq,
         status = excluded.status, tenant = excluded.tenant, ended_at = excluded.ended_at,
         updated_at = excluded.updated_at,
         ended_seen_at = CASE WHEN excluded.ended_seen_at IS NULL THEN NULL
           ELSE COALESCE(sessions.ended_seen_at, excluded.ended_seen_at) END
       WHERE excluded.last_seq >= sessions.last_seq`,
      daemonId,
      info.id,
      json(info),
      info.last_seq,
      info.status,
      info.tenant ?? null,
      info.created_at,
      info.ended_at ?? null,
      now,
      info.ended_at ? now : null,
    );
    return result.changes > 0;
  }

  get(daemonId: string, sessionId: string): SessionView | undefined {
    const row = this.db.get<{ info: string }>(
      "SELECT info FROM sessions WHERE daemon_id = ? AND session_id = ?",
      daemonId,
      sessionId,
    );
    return row ? { ...parseJson<SessionInfo>(row.info), daemon_id: daemonId } : undefined;
  }

  has(daemonId: string, sessionId: string): boolean {
    return this.get(daemonId, sessionId) !== undefined;
  }

  count(daemonId: string): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE daemon_id = ?", daemonId)!.n;
  }

  /** Newest first, filtered and scoped. */
  list(query: SessionQuery): { sessions: SessionView[]; more: boolean } {
    const params: SqlValue[] = [];
    const where: string[] = [scopeClause("tenant", query.scope, params)];
    if (query.daemon_id) {
      where.push("daemon_id = ?");
      params.push(query.daemon_id);
    }
    if (query.status?.length) {
      where.push(`status IN (${query.status.map(() => "?").join(", ")})`);
      params.push(...query.status);
    }
    if (query.tenant !== undefined) {
      where.push("tenant = ?");
      params.push(query.tenant);
    }
    if (query.pending_approvals) where.push("status = 'waiting_approval'");
    if (query.before) {
      const anchor = this.db.get<{ created_at: string }>(
        "SELECT created_at FROM sessions WHERE session_id = ?",
        query.before,
      );
      if (anchor) {
        where.push("(created_at < ? OR (created_at = ? AND session_id < ?))");
        params.push(anchor.created_at, anchor.created_at, query.before);
      }
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const rows = this.db.all<{ daemon_id: string; info: string }>(
      `SELECT daemon_id, info FROM sessions WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC, session_id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    return {
      sessions: rows.slice(0, limit).map((r) => ({ ...parseJson<SessionInfo>(r.info), daemon_id: r.daemon_id })),
      more: rows.length > limit,
    };
  }

  /** Sessions with open approvals on one daemon. */
  pending(daemonId: string): SessionInfo[] {
    return this.db
      .all<{ info: string }>("SELECT info FROM sessions WHERE daemon_id = ? AND status = 'waiting_approval'", daemonId)
      .map((r) => parseJson<SessionInfo>(r.info));
  }

  forgetDaemon(daemonId: string): void {
    this.db.run("DELETE FROM sessions WHERE daemon_id = ?", daemonId);
    this.db.run("DELETE FROM pruned_sessions WHERE daemon_id = ?", daemonId);
  }

  /**
   * Retention (DESIGN 3.3): sessions Console first saw ended before `beforeIso`, by Console's own clock (a daemon's
   * clock or a late `ended_at` decides nothing). Each removed session leaves a tombstone. Returns the removed keys.
   */
  prune(beforeIso: string): { daemon_id: string; session_id: string }[] {
    const rows = this.db.all<{ daemon_id: string; session_id: string }>(
      "SELECT daemon_id, session_id FROM sessions WHERE ended_seen_at IS NOT NULL AND ended_seen_at < ?",
      beforeIso,
    );
    this.db.tx(() => {
      for (const r of rows)
        this.db.run(
          "INSERT OR REPLACE INTO pruned_sessions (daemon_id, session_id, pruned_at) VALUES (?, ?, ?)",
          r.daemon_id,
          r.session_id,
          this.now(),
        );
      this.db.run("DELETE FROM sessions WHERE ended_seen_at IS NOT NULL AND ended_seen_at < ?", beforeIso);
    });
    return rows;
  }
}
