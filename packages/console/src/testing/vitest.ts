/**
 * `@viewportai/console/testing/vitest`: matchers (`expect.extend` on import) and the `DaemonTransport` contract
 * suite. Matchers poll with real timers for up to 2 s, so they work with a test Console driven by a FakeClock.
 *
 *   await expect(tc.inbox).toHaveItem({ action: { tool_name: "Bash" } });
 *   await expect(tc.receipts).toHaveReceipt("approval_decided", { status: "approved" });
 */
import { expect } from "vitest";
import type { InboxProbe, ReceiptsProbe } from "./index.js";

export { describeDaemonTransport, until } from "./transport-contract.js";

const POLL_MS = 2000;

async function poll<T>(read: () => T[], match: (value: T) => boolean): Promise<T | undefined> {
  const deadline = Date.now() + POLL_MS;
  for (;;) {
    const found = read().find(match);
    if (found || Date.now() > deadline) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
}

expect.extend({
  async toHaveItem(received: InboxProbe, expected: Record<string, unknown>) {
    const found = await poll(received.items, (item) =>
      this.equals(item, expect.objectContaining(deepContaining(expected))),
    );
    return {
      pass: found !== undefined,
      message: () =>
        found
          ? `expected no inbox item matching ${this.utils.printExpected(expected)}`
          : `expected an inbox item matching ${this.utils.printExpected(expected)}; items: ${this.utils.printReceived(received.items())}`,
    };
  },
  async toHaveReceipt(received: ReceiptsProbe, kind: string, expected: Record<string, unknown> = {}) {
    const found = await poll(
      received.list,
      (r) => r.kind === kind && this.equals(r, expect.objectContaining(deepContaining(expected))),
    );
    return {
      pass: found !== undefined,
      message: () =>
        found
          ? `expected no ${kind} receipt matching ${this.utils.printExpected(expected)}`
          : `expected a ${kind} receipt matching ${this.utils.printExpected(expected)}; receipts: ${this.utils.printReceived(received.list())}`,
    };
  },
});

/** Nested plain objects match partially, like `toMatchObject`. */
function deepContaining(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
        ? expect.objectContaining(deepContaining(v as Record<string, unknown>))
        : v,
    ]),
  );
}

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    /** An inbox item matching `expected` (nested objects match partially). */
    toHaveItem(expected: Record<string, unknown>): Promise<void>;
    /** A receipt of `kind` in Console's chain matching `expected`. */
    toHaveReceipt(kind: string, expected?: Record<string, unknown>): Promise<void>;
  }
}
