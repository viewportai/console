/**
 * Time: countdowns corrected for clock skew (DESIGN 4.6, 6.4), durations, relative times.
 *
 * Three clocks meet in a countdown. An approval's `expires_at` is on the source's clock (a daemon's own clock),
 * Console measures each daemon's skew (`clock_skew_ms` = daemon minus Console), and this browser measures its own
 * offset to Console from the `Date` header. The source's "now", as seen from here, is
 * `browser now + server offset + daemon skew`.
 */

export interface Clocks {
  /** Browser time, ms since the epoch. */
  now: number;
  /** Console's clock minus this browser's, ms. */
  serverOffsetMs: number;
  /** The source's clock minus Console's, ms (0 for HITL sources). */
  skewMs: number;
}

/** Milliseconds until `expiresAt` on the source's clock. Negative once it has passed. */
export function remainingMs(expiresAt: string, clocks: Clocks): number {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return Number.NaN;
  return at - (clocks.now + clocks.serverOffsetMs + clocks.skewMs);
}

/** `1:04:09`, `4:12`, `0:09`, or `expired`. */
export function formatCountdown(ms: number): string {
  if (Number.isNaN(ms)) return "unknown";
  if (ms <= 0) return "expired";
  const total = Math.ceil(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Urgency of a countdown, for its color: under a minute is urgent, under five is soon. */
export function urgency(ms: number): "expired" | "urgent" | "soon" | "calm" {
  if (Number.isNaN(ms) || ms <= 0) return "expired";
  if (ms < 60_000) return "urgent";
  if (ms < 5 * 60_000) return "soon";
  return "calm";
}

/** `12 ms`, `8.1 s`, `2m 03s`, `1h 12m`, `2d 4h`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/** `just now`, `42s ago`, `5m ago`, `3h ago`, `Nov 24`. */
export function relativeTime(at: string | null | undefined, now = Date.now()): string {
  if (!at) return "";
  const t = Date.parse(at);
  if (Number.isNaN(t)) return at;
  const diff = now - t;
  // A few seconds either way (clock skew, a `now` from just before the answer arrived) is "just now".
  if (Math.abs(diff) < 5_000) return "just now";
  if (diff < 0) return "in the future";
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** `10:41:12` today, else `Nov 24, 10:41`. With `ms`, `10:41:12.004`. */
export function formatTime(at: string | null | undefined, options: { ms?: boolean; now?: number } = {}): string {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  const now = new Date(options.now ?? Date.now());
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const withMs = options.ms ? `${time}.${String(d.getMilliseconds()).padStart(3, "0")}` : time;
  return sameDay ? withMs : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${withMs}`;
}

/** Console's clock minus the browser's, from a response's `Date` header sent between `sentAt` and `receivedAt`. */
export function offsetFromDateHeader(dateHeader: string | null, sentAt: number, receivedAt: number): number {
  if (!dateHeader) return 0;
  const server = Date.parse(dateHeader);
  if (Number.isNaN(server)) return 0;
  // The header has one-second resolution: assume the middle of that second, at the middle of the round trip.
  const offset = server + 500 - (sentAt + receivedAt) / 2;
  // Under two seconds is within the header's own precision; treat it as no offset.
  return Math.abs(offset) < 2000 ? 0 : Math.round(offset);
}
