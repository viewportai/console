import { describe, expect, it } from "vitest";
import {
  formatCountdown,
  formatDuration,
  formatTime,
  offsetFromDateHeader,
  relativeTime,
  remainingMs,
  urgency,
} from "../src/lib/time";

describe("countdowns corrected for skew (DESIGN 4.6, 6.4)", () => {
  const expires = "2026-11-25T10:05:00.000Z";
  const now = Date.parse("2026-11-25T10:00:00.000Z");
  it("counts down on the source's clock", () => {
    expect(remainingMs(expires, { now, serverOffsetMs: 0, skewMs: 0 })).toBe(300_000);
  });
  it("a daemon clock ahead of Console's leaves less time", () => {
    // The daemon is 90 s ahead: its now is 10:01:30, so 3:30 remain on its clock.
    expect(remainingMs(expires, { now, serverOffsetMs: 0, skewMs: 90_000 })).toBe(210_000);
  });
  it("the browser's own offset to Console counts too", () => {
    // This browser runs 60 s behind Console, and the daemon 30 s behind Console.
    expect(remainingMs(expires, { now, serverOffsetMs: 60_000, skewMs: -30_000 })).toBe(270_000);
  });
  it("is NaN for an unparsable time, and formats as unknown", () => {
    const ms = remainingMs("not a time", { now, serverOffsetMs: 0, skewMs: 0 });
    expect(Number.isNaN(ms)).toBe(true);
    expect(formatCountdown(ms)).toBe("unknown");
    expect(urgency(ms)).toBe("expired");
  });
  it("formats and grades countdowns", () => {
    expect(formatCountdown(252_000)).toBe("4:12");
    expect(formatCountdown(9_001)).toBe("0:10");
    expect(formatCountdown(3_849_000)).toBe("1:04:09");
    expect(formatCountdown(2 * 86_400_000 + 3_600_000)).toBe("2d 1h");
    expect(formatCountdown(0)).toBe("expired");
    expect(urgency(30_000)).toBe("urgent");
    expect(urgency(120_000)).toBe("soon");
    expect(urgency(600_000)).toBe("calm");
  });
  it("measures Console's clock from the Date header, ignoring sub-second noise", () => {
    const sent = Date.parse("2026-11-25T10:00:00.000Z");
    expect(offsetFromDateHeader(new Date(sent + 10_000).toUTCString(), sent, sent + 100)).toBe(10_450);
    expect(offsetFromDateHeader(new Date(sent).toUTCString(), sent, sent + 100)).toBe(0);
    expect(offsetFromDateHeader(null, sent, sent)).toBe(0);
    expect(offsetFromDateHeader("garbage", sent, sent)).toBe(0);
  });
});

describe("durations and times", () => {
  it("formats durations at every scale", () => {
    expect(formatDuration(12)).toBe("12 ms");
    expect(formatDuration(8_100)).toBe("8.1 s");
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(123_000)).toBe("2m 03s");
    expect(formatDuration(4_320_000)).toBe("1h 12m");
    expect(formatDuration(2 * 86_400_000 + 4 * 3_600_000)).toBe("2d 4h");
    expect(formatDuration(null)).toBe("");
  });
  it("says how long ago", () => {
    const now = Date.parse("2026-11-25T10:00:00Z");
    expect(relativeTime("2026-11-25T09:59:58Z", now)).toBe("just now");
    // A decision stamped a moment after a stale `now`, or a little clock skew, is not "in the future".
    expect(relativeTime("2026-11-25T10:00:03Z", now)).toBe("just now");
    expect(relativeTime("2026-11-25T10:01:00Z", now)).toBe("in the future");
    expect(relativeTime("2026-11-25T09:59:00Z", now)).toBe("1m ago");
    expect(relativeTime("2026-11-25T07:00:00Z", now)).toBe("3h ago");
    expect(relativeTime("2026-11-25T10:00:10Z", now)).toBe("in the future");
    expect(relativeTime(null, now)).toBe("");
    expect(relativeTime("nope", now)).toBe("nope");
    expect(formatTime("nope")).toBe("nope");
    expect(formatTime(undefined)).toBe("");
    expect(formatTime("2026-11-25T10:00:00.004Z", { ms: true, now: Date.parse("2026-11-25T10:00:00Z") })).toMatch(
      /\.004$/,
    );
  });
});
