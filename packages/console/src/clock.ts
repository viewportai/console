/**
 * Time, injectable so every wait is deterministic in tests (FOUNDATIONS 12.1). The same shape as the daemon's
 * `Clock`, so one `FakeClock` from `@viewportai/daemon/testing` drives a test supervisor and a test Console together.
 */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  setTimeout(callback: () => void, ms: number): ClockTimer;
  clearTimeout(timer: ClockTimer): void;
}

/** Opaque timer handle. */
export interface ClockTimer {
  readonly __timer?: never;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer as unknown as ClockTimer;
  },
  clearTimeout: (timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>),
};

/** RFC 3339 UTC with millisecond precision. */
export const isoAt = (ms: number): string => new Date(ms).toISOString();
export const isoNow = (clock: Clock): string => isoAt(clock.now());

/** Resolve after `ms` of this clock's time, or reject with the signal's reason. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = clock.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clock.clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Full-jitter exponential backoff: a random delay in [0, min(cap, base * 2^attempt)]. */
export function backoff(attempt: number, options: { baseMs: number; capMs: number; random?: () => number }): number {
  const ceiling = Math.min(options.capMs, options.baseMs * 2 ** Math.min(attempt, 30));
  return Math.max(options.baseMs, Math.floor((options.random ?? Math.random)() * ceiling));
}
