import { type ConsoleClient, type LiveMessage, Presence } from "@viewportai/console/client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { LiveHub } from "../../lib/live";
import type { EventRecordLike } from "./model";

/**
 * One session's events in the browser, with the same presence-based bookkeeping as the server cache (DESIGN 5.2:
 * one shared module, so ordering and dedupe are identical on both sides). History is read over HTTP in pages;
 * live events arrive on the session topic; a `session.lagged` range or any hole below the newest seq is refetched.
 */
export class SessionStream {
  readonly presence = new Presence();
  /** Held events in seq order, kept sorted by insertion (live events almost always append). */
  #sorted: EventRecordLike[] = [];
  #snapshot: EventRecordLike[] = [];
  #snapshotAt = -1;
  /** `output` events in seq order, for the terminal, and how often one landed before the end (a hole fill). */
  #outputs: EventRecordLike[] = [];
  #outputRewinds = 0;
  #version = 0;
  #listeners = new Set<() => void>();
  #filling = false;
  #closed = false;
  loading = true;
  error: unknown = null;
  /** Events the daemon compacted away before Console could read them. */
  compacted = 0;

  constructor(
    private readonly client: ConsoleClient,
    readonly daemonId: string,
    readonly sessionId: string,
  ) {}

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };

  get version() {
    return this.#version;
  }

  /** Every held event in seq order: a new array after each change (React memoizes on identity), none in between. */
  get records(): EventRecordLike[] {
    if (this.#snapshotAt !== this.#version) {
      this.#snapshot = this.#sorted.slice();
      this.#snapshotAt = this.#version;
    }
    return this.#snapshot;
  }

  /** `output` events in seq order. Append-only unless `outputRewinds` changed (then rewrite from the start). */
  get outputs(): readonly EventRecordLike[] {
    return this.#outputs;
  }

  get outputRewinds(): number {
    return this.#outputRewinds;
  }

  #notify() {
    this.#version++;
    for (const fn of this.#listeners) fn();
  }

  /** Add one record; false when it was already held (exactly-once by presence). */
  add(record: EventRecordLike): boolean {
    if (!this.presence.add(record.seq)) return false;
    insertSorted(this.#sorted, record);
    if (record.event.type === "output" && !insertSorted(this.#outputs, record)) this.#outputRewinds++;
    return true;
  }

  /** Read pages after `afterSeq` until the daemon says there is no more, or up to `untilSeq` (a gap's end). */
  async fill(afterSeq = this.presence.contiguousThrough, untilSeq = Number.POSITIVE_INFINITY): Promise<void> {
    let after = afterSeq;
    for (let page = 0; page < 200 && !this.#closed && after < untilSeq; page++) {
      const result = await this.client.sessions.events(this.daemonId, this.sessionId, {
        after_seq: after,
        limit: Math.max(1, Math.min(2000, untilSeq - after)),
      });
      const first = result.events[0];
      // The daemon compacted what came before its earliest event: a permanent gap, never refetched.
      if (first && first.seq > after + 1 && result.cursor.compacted > 0) {
        this.presence.compact(after + 1, first.seq - 1);
        this.compacted = this.presence.compactedCount;
      }
      let added = false;
      for (const r of result.events) added = this.add(r as EventRecordLike) || added;
      this.presence.observe(result.cursor.latest_seq);
      if (added) this.#notify();
      if (!result.more || result.events.length === 0) break;
      after = result.events.at(-1)!.seq;
    }
  }

  /** Refetch every hole below the newest seq seen. */
  async fillHoles(): Promise<void> {
    if (this.#filling || this.loading) return;
    this.#filling = true;
    try {
      // Fill each gap up to its end, and go again while new gaps appear (live events keep arriving), until none
      // are left or a round makes no progress (the daemon no longer has them).
      for (let round = 0; round < 20 && !this.#closed; round++) {
        const holes = this.presence.holes();
        if (holes.length === 0) break;
        const before = this.presence.contiguousThrough + this.#sorted.length;
        for (const [from, to] of holes) await this.fill(from - 1, to);
        if (this.presence.contiguousThrough + this.#sorted.length === before) break;
      }
    } catch (error) {
      this.error = error;
      this.#notify();
    } finally {
      this.#filling = false;
    }
  }

  async start(): Promise<void> {
    try {
      await this.fill(0);
      this.error = null;
    } catch (error) {
      this.error = error;
    } finally {
      this.loading = false;
      this.#notify();
    }
    // Live events that arrived during the first read may have left holes.
    await this.fillHoles();
  }

  /** A message from the session topic. */
  onLive(message: LiveMessage): void {
    if (message.type === "event") {
      const { type: _t, daemon_id: _d, ...record } = message;
      if (this.add(record as EventRecordLike)) this.#notify();
      // A seq beyond the next expected one leaves a hole: fetch it.
      if (this.presence.holes().length > 0) void this.fillHoles();
      return;
    }
    if (message.type === "session.lagged") {
      this.presence.observe(message.resume_from_seq - 1);
      void this.fillHoles();
      return;
    }
    if (message.type === "result" && message.ok && message.data) {
      const latest = (message.data as { latest_seq?: number }).latest_seq;
      if (typeof latest === "number") this.presence.observe(latest);
      void this.fillHoles();
    }
  }

  close() {
    this.#closed = true;
  }
}

/** Insert by seq; true when it went at the end (the common case: a live event). */
export function insertSorted(list: EventRecordLike[], record: EventRecordLike): boolean {
  const last = list.at(-1);
  if (!last || last.seq < record.seq) {
    list.push(record);
    return true;
  }
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.seq < record.seq) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, record);
  return false;
}

/** The stream for one session while a screen shows it: history, live events and hole fills. */
export function useSessionStream(client: ConsoleClient, live: LiveHub, daemonId: string, sessionId: string) {
  const stream = useMemo(() => new SessionStream(client, daemonId, sessionId), [client, daemonId, sessionId]);
  useEffect(() => {
    void stream.start();
    const unwatch = live.watchSession(
      daemonId,
      sessionId,
      (m) => stream.onLive(m),
      () => void stream.fillHoles(),
    );
    return () => {
      unwatch();
      stream.close();
    };
  }, [stream, live, daemonId, sessionId]);
  useSyncExternalStore(stream.subscribe, () => stream.version);
  return stream;
}
