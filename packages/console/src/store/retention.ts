import type { EventCache } from "../cache/event-cache.js";
import type { Clock, ClockTimer } from "../clock.js";
import type { SessionStore } from "../daemons/session-store.js";
import type { Inbox } from "../inbox/inbox.js";

/** How often retention runs after the sweep at startup. */
export const RETENTION_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface RetentionOptions {
  clock: Clock;
  sessions: SessionStore;
  cache: EventCache;
  inbox: Inbox;
  /** Days to keep ended sessions and resolved inbox items (DESIGN 3.3: 30 and 90 by default). */
  retention: { sessions_days: number; inbox_days: number };
}

/**
 * Retention (DESIGN 3.3), at startup and then every hour: sessions that ended more than `sessions_days` ago go, with
 * their cached events; inbox items resolved more than `inbox_days` ago go, with their finished outbox rows. Receipts
 * are never deleted.
 */
export class Retention {
  #timer: ClockTimer | undefined;
  #stopped = false;

  constructor(private readonly o: RetentionOptions) {}

  start(): void {
    this.run();
    this.#arm();
  }

  /** One sweep. Returns what it removed. */
  run(): { sessions: number; inbox: number } {
    const now = this.o.clock.now();
    const iso = (days: number) => new Date(now - days * DAY_MS).toISOString();
    const ended = this.o.sessions.prune(iso(this.o.retention.sessions_days));
    for (const s of ended) this.o.cache.forgetSession(s.daemon_id, s.session_id);
    const inbox = this.o.inbox.prune(iso(this.o.retention.inbox_days));
    return { sessions: ended.length, inbox };
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) this.o.clock.clearTimeout(this.#timer);
  }

  #arm(): void {
    if (this.#stopped) return;
    this.#timer = this.o.clock.setTimeout(() => {
      try {
        this.run();
      } finally {
        this.#arm();
      }
    }, RETENTION_INTERVAL_MS);
  }
}
