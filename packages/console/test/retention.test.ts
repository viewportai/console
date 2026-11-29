import type { SessionInfo } from "@viewportai/daemon/protocol";
import { describe, expect, it } from "vitest";
import { createTestConsole } from "../src/testing/index.js";
import { testSessionCwd } from "../src/testing/session-cwd.js";

const DAY = 24 * 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function session(id: string, endedAt: string | undefined): SessionInfo {
  return {
    id,
    runner: "agent",
    cwd: testSessionCwd(),
    status: endedAt ? "exited" : "running",
    created_at: iso(0),
    ...(endedAt ? { ended_at: endedAt } : {}),
    last_seq: 1,
    pending_approvals: [],
  } as SessionInfo;
}

/** DESIGN 3.3: ended sessions 30 days, resolved inbox items 90 days, swept at startup and hourly. */
describe("retention", () => {
  it("prunes old ended sessions with their events and old resolved items with their outbox rows, on a timer", async () => {
    await using tc = await createTestConsole({ config: { retention: { sessions_days: 30, inbox_days: 90 } } });
    const { sessions, db } = tc.app.services;
    const now = tc.clock.now();
    // Retention counts from when Console first saw a session ended, by its own clock: these two ended long ago by
    // the daemon's clock, but Console saw "old" end 31 days ago and "new" end 29 days ago.
    sessions.apply("vpd_a", session("ses_00000000000000000000000old", iso(now - 400 * DAY)));
    db.run(
      "UPDATE sessions SET ended_seen_at = ? WHERE session_id = 'ses_00000000000000000000000old'",
      iso(now - 31 * DAY),
    );
    sessions.apply("vpd_a", session("ses_00000000000000000000000new", iso(now - 400 * DAY)));
    db.run(
      "UPDATE sessions SET ended_seen_at = ? WHERE session_id = 'ses_00000000000000000000000new'",
      iso(now - 29 * DAY),
    );
    sessions.apply("vpd_a", session("ses_000000000000000000000000run", undefined));
    db.run(
      "INSERT INTO events (daemon_id, session_id, seq, at, type, body, bytes) VALUES ('vpd_a', 'ses_00000000000000000000000old', 1, ?, 'output', '{}', 2)",
      iso(now),
    );
    const item = (key: string, resolved: string | null) =>
      db.run(
        "INSERT INTO inbox (key, source_kind, source_id, approval_id, status, expires_at, item, created_at, updated_at, resolved_at) VALUES (?, 'hitl', 'hsrc_x', ?, 'approved', ?, '{}', ?, ?, ?)",
        key,
        key,
        iso(now),
        iso(now),
        iso(now),
        resolved,
      );
    item("old", iso(now - 91 * DAY));
    item("recent", iso(now - 10 * DAY));
    item("open", null);
    db.run(
      "INSERT INTO outbox (id, item_key, principal, digest, kind, target, body, state, next_at, expires_at, created_at) VALUES ('o1', 'old', 'p', 'd', 'hitl', 't', '{}', 'done', 0, ?, ?)",
      iso(now),
      iso(now),
    );

    // The sweep at startup ran before these rows existed; the hourly one removes the old ones.
    await tc.advance(60 * 60_000);
    const left = (sql: string) => db.all<{ k: string }>(sql).map((r) => r.k);
    expect(left("SELECT session_id AS k FROM sessions ORDER BY k")).toEqual([
      "ses_000000000000000000000000run",
      "ses_00000000000000000000000new",
    ]);
    expect(left("SELECT session_id AS k FROM events")).toEqual([]);
    // The daemon still lists the pruned session; Console does not take it back.
    expect(sessions.apply("vpd_a", session("ses_00000000000000000000000old", iso(now - 400 * DAY)))).toBe(false);
    expect(left("SELECT session_id AS k FROM sessions WHERE session_id = 'ses_00000000000000000000000old'")).toEqual(
      [],
    );
    expect(left("SELECT key AS k FROM inbox ORDER BY k")).toEqual(["open", "recent"]);
    expect(left("SELECT id AS k FROM outbox")).toEqual([]);
  });
});
