import { QueryClient } from "@tanstack/react-query";
import { ConsoleClient, type DaemonView, type InboxItem, type SessionView } from "@viewportai/console/client";
import { describe, expect, it, vi } from "vitest";
import { hasStructuredEvents } from "../src/features/sessions/SessionTimeline";
import { insertSorted, SessionStream } from "../src/features/sessions/stream";
import { applyLiveMessage } from "../src/lib/live";
import {
  forgetRecent,
  mergeRecentItems,
  mergeRecentSessions,
  qk,
  rememberItem,
  rememberSession,
} from "../src/lib/queries";
import { item } from "./fixtures";

const ev = (seq: number) => ({
  session_id: "ses_1",
  seq,
  at: "2026-11-25T10:00:00Z",
  event: { type: "output", stream: "pty", data: `${seq}` },
});

/** A client whose `/events` route serves seqs 1..latest, from `after_seq`, `limit` at a time. */
function eventsClient(latest: number, options: { first?: number; compacted?: number } = {}) {
  const calls: number[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const after = Number(url.searchParams.get("after_seq") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 500);
    calls.push(after);
    const from = Math.max(after + 1, options.first ?? 1);
    const events = [];
    for (let s = from; s <= latest && events.length < limit; s++) events.push(ev(s));
    const more = events.length > 0 && events.at(-1)!.seq < latest;
    return new Response(
      JSON.stringify({
        events,
        more,
        cursor: {
          contiguous_through: latest,
          holes: [],
          latest_seq: latest,
          compacted: options.compacted ?? 0,
          output_cached: true,
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  return { client: new ConsoleClient({ url: "http://c.test", token: "t", fetch: fetch as never }), calls };
}

describe("a session's events in the browser (DESIGN 5.2)", () => {
  it("reads history, then dedupes live events by presence", async () => {
    const { client } = eventsClient(3);
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    await stream.start();
    expect(stream.records.map((r) => r.seq)).toEqual([1, 2, 3]);
    stream.onLive({ type: "event", daemon_id: "vpd_a", ...ev(3) } as never);
    stream.onLive({ type: "event", daemon_id: "vpd_a", ...ev(4) } as never);
    expect(stream.records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(stream.loading).toBe(false);
  });

  it("refetches a hole left by a lagged stream", async () => {
    const { client, calls } = eventsClient(10);
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    await stream.start();
    calls.length = 0;
    // Pretend 11..14 were skipped and 15 arrived; the server has them now.
    const more = eventsClient(15);
    (stream as unknown as { client: ConsoleClient }).client = more.client;
    stream.onLive({ type: "event", daemon_id: "vpd_a", ...ev(15) } as never);
    await vi.waitFor(() =>
      expect(stream.records.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
    );
    expect(more.calls[0]).toBe(10);
    stream.onLive({
      type: "session.lagged",
      daemon_id: "vpd_a",
      session_id: "ses_1",
      skipped_from_seq: 16,
      resume_from_seq: 18,
    });
    stream.onLive({ type: "result", ok: true, data: { latest_seq: 15 } });
    stream.close();
  });

  it("records compaction as a permanent gap", async () => {
    const { client } = eventsClient(8, { first: 6, compacted: 5 });
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    await stream.start();
    expect(stream.records.map((r) => r.seq)).toEqual([6, 7, 8]);
    expect(stream.compacted).toBe(5);
    expect(stream.presence.holes()).toEqual([]);
  });

  it("surfaces a read error", async () => {
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async () =>
        new Response('{"code":"console.daemon_offline","message":"offline"}', { status: 503 })) as never,
    });
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    await stream.start();
    expect((stream.error as Error).message).toBe("offline");
  });
});

describe("events stay in seq order without re-sorting", () => {
  it("appends in order and inserts a late event in place", () => {
    const list = [ev(1), ev(2), ev(5)] as never[];
    expect(insertSorted(list, ev(6) as never)).toBe(true);
    expect(insertSorted(list, ev(3) as never)).toBe(false);
    expect((list as { seq: number }[]).map((r) => r.seq)).toEqual([1, 2, 3, 5, 6]);
    expect(insertSorted([], ev(1) as never)).toBe(true);
  });

  it("counts a rewind when a hole fill lands output below what the terminal wrote", async () => {
    const { client } = eventsClient(2);
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    await stream.start();
    const first = stream.records;
    expect(stream.records).toBe(first); // the same snapshot until something changes
    expect(stream.outputRewinds).toBe(0);
    stream.add(ev(5) as never);
    expect(stream.outputRewinds).toBe(0);
    stream.add(ev(4) as never);
    expect(stream.outputRewinds).toBe(1);
    expect(stream.outputs.map((r) => r.seq)).toEqual([1, 2, 4, 5]);
    stream.close();
  });

  it("bounds each fill to its gap and loops until no gap is left", async () => {
    const { client, calls } = eventsClient(30);
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    stream.loading = false;
    for (const s of [1, 2, 10, 30]) stream.add(ev(s) as never);
    await stream.fillHoles();
    expect(stream.presence.holes()).toEqual([]);
    expect(stream.records).toHaveLength(30);
    // Gaps 3..9 and 11..29: each read starts at its gap and stops at its end.
    expect(calls.slice(0, 2)).toEqual([2, 10]);
  });

  it("stops when the daemon no longer has a gap's events", async () => {
    const { client } = eventsClient(5, { first: 4 });
    const stream = new SessionStream(client, "vpd_a", "ses_1");
    stream.loading = false;
    stream.add(ev(6) as never);
    await stream.fillHoles();
    expect(stream.presence.holes()).toEqual([[1, 3]]);
  });
});

describe("live messages update the cached lists", () => {
  const daemon = (id: string, over: Partial<DaemonView> = {}) =>
    ({ daemon_id: id, name: id, connection: { status: "online", path: "direct" }, ...over }) as DaemonView;
  const sess = (id: string, last_seq: number) =>
    ({ id, last_seq, status: "running", created_at: "x", pending_approvals: [] }) as unknown as SessionView;

  it("upserts inbox items and announces only new pending ones", () => {
    const q = new QueryClient();
    const announced: string[] = [];
    const a = item({ key: "a" });
    applyLiveMessage(q, { type: "result", ok: true, data: { items: [a] } });
    applyLiveMessage(q, { type: "inbox.updated", item: { ...a, status: "approved" } as InboxItem }, (i) =>
      announced.push(i.key),
    );
    applyLiveMessage(q, { type: "inbox.updated", item: item({ key: "b" }) }, (i) => announced.push(i.key));
    expect(q.getQueryData<InboxItem[]>(qk.inbox)?.map((i) => [i.key, i.status])).toEqual([
      ["a", "approved"],
      ["b", "pending"],
    ]);
    expect(announced).toEqual(["b"]);
  });

  it("replaces, adds and removes daemons", () => {
    const q = new QueryClient();
    applyLiveMessage(q, { type: "result", ok: true, data: { daemons: [daemon("vpd_a")] } });
    applyLiveMessage(q, { type: "daemon.updated", daemon: daemon("vpd_a", { name: "renamed" }) });
    applyLiveMessage(q, { type: "daemon.updated", daemon: daemon("vpd_b") });
    expect(q.getQueryData<DaemonView[]>(qk.daemons)?.map((d) => d.name)).toEqual(["renamed", "vpd_b"]);
    applyLiveMessage(q, { type: "daemon.updated", daemon: { daemon_id: "vpd_a", removed: true } as never });
    expect(q.getQueryData<DaemonView[]>(qk.daemons)?.map((d) => d.daemon_id)).toEqual(["vpd_b"]);
  });

  it("never lets an older session copy replace a newer one (last_seq never decreases)", () => {
    const q = new QueryClient();
    q.setQueryData(qk.sessions({}), { sessions: [{ ...sess("ses_1", 10), daemon_id: "vpd_a" }], more: false });
    q.setQueryData(qk.session("vpd_a", "ses_1"), { session: { ...sess("ses_1", 10), daemon_id: "vpd_a" } });
    applyLiveMessage(q, { type: "session.updated", daemon_id: "vpd_a", session: sess("ses_1", 5) as never });
    expect(q.getQueryData<{ sessions: SessionView[] }>(qk.sessions({}))?.sessions[0]?.last_seq).toBe(10);
    applyLiveMessage(q, { type: "session.updated", daemon_id: "vpd_a", session: sess("ses_1", 12) as never });
    applyLiveMessage(q, { type: "session.updated", daemon_id: "vpd_a", session: sess("ses_2", 1) as never });
    const list = q.getQueryData<{ sessions: SessionView[] }>(qk.sessions({}))!.sessions;
    expect(list.map((s) => [s.id, s.last_seq])).toEqual([
      ["ses_2", 1],
      ["ses_1", 12],
    ]);
    expect(q.getQueryData<{ session: SessionView }>(qk.session("vpd_a", "ses_1"))?.session.last_seq).toBe(12);
  });
});

describe("no push is lost between the list read and the live subscription", () => {
  const s = (id: string, last_seq: number) =>
    ({
      id,
      daemon_id: "vpd_a",
      last_seq,
      status: "running",
      created_at: "x",
      pending_approvals: [],
    }) as unknown as SessionView;
  it("merges sessions pushed during a list read: missing ones added, older copies replaced", () => {
    forgetRecent();
    rememberSession(s("ses_new", 1));
    rememberSession(s("ses_old", 9));
    const merged = mergeRecentSessions([s("ses_old", 4), s("ses_kept", 2)]);
    expect(merged.map((x) => [x.id, x.last_seq])).toEqual([
      ["ses_new", 1],
      ["ses_old", 9],
      ["ses_kept", 2],
    ]);
    // A fetched copy newer than the push wins.
    expect(mergeRecentSessions([s("ses_old", 12)]).find((x) => x.id === "ses_old")?.last_seq).toBe(12);
    // Pushes expire after a minute.
    expect(mergeRecentSessions([], Date.now() + 120_000)).toEqual([]);
    forgetRecent();
  });

  it("the inbox topic's first result is remembered, so an older read cannot drop its items", () => {
    forgetRecent();
    const q = new QueryClient();
    applyLiveMessage(q, { type: "result", ok: true, data: { items: [item({ key: "hitl-1" })] } });
    expect(mergeRecentItems([]).map((i) => i.key)).toEqual(["hitl-1"]);
    forgetRecent();
  });

  it("merges inbox pushes during a read, never stepping a decided item back", () => {
    forgetRecent();
    rememberItem(item({ key: "fresh" }));
    rememberItem({ ...item({ key: "x" }), status: "approved" } as InboxItem);
    const merged = mergeRecentItems([item({ key: "x" })]);
    expect(merged.map((i) => [i.key, i.status])).toEqual([
      ["x", "approved"],
      ["fresh", "pending"],
    ]);
    forgetRecent();
  });

  it("the daemons topic's first result reconciles the session lists, and pushes are remembered", async () => {
    forgetRecent();
    const q = new QueryClient();
    await q.fetchQuery({ queryKey: qk.sessions({}), queryFn: async () => ({ sessions: [], more: false }) });
    expect(q.getQueryState(qk.sessions({}))?.isInvalidated).toBe(false);
    applyLiveMessage(q, { type: "result", ok: true, data: { daemons: [] } });
    expect(q.getQueryState(qk.sessions({}))?.isInvalidated).toBe(true);
    applyLiveMessage(q, { type: "session.updated", daemon_id: "vpd_a", session: s("ses_9", 3) as never });
    expect(mergeRecentSessions([]).map((x) => x.id)).toEqual(["ses_9"]);
    forgetRecent();
  });
});

describe("the timeline of a command session", () => {
  it("has nothing to draw when there are only status and output events", () => {
    expect(hasStructuredEvents({ events: [{ type: "status" }, { type: "output" }] } as never)).toBe(false);
    expect(hasStructuredEvents({ events: [{ type: "status" }, { type: "tool_call" }] } as never)).toBe(true);
    expect(hasStructuredEvents({ events: [] } as never)).toBe(false);
  });
});
