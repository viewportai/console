import { describe, expect, it } from "vitest";
import { whenVisible } from "../src/lib/when-visible";

function fakeDoc(state: { prerendering: boolean; visibilityState: DocumentVisibilityState }) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    get prerendering() {
      return state.prerendering;
    },
    get visibilityState() {
      return state.visibilityState;
    },
    addEventListener: (type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
    fire: (type: string) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    count: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

describe("a single-use sign-in link is spent only by a visible navigation", () => {
  it("resolves at once for a visible page", async () => {
    await expect(
      whenVisible(fakeDoc({ prerendering: false, visibilityState: "visible" }) as never),
    ).resolves.toBeUndefined();
  });
  it("waits through prerendering and a hidden tab", async () => {
    const state = { prerendering: true, visibilityState: "hidden" as DocumentVisibilityState };
    const doc = fakeDoc(state);
    let done = false;
    const p = whenVisible(doc as never).then(() => {
      done = true;
    });
    doc.fire("visibilitychange");
    await Promise.resolve();
    expect(done).toBe(false);
    state.prerendering = false;
    doc.fire("prerenderingchange");
    await Promise.resolve();
    expect(done).toBe(false); // still hidden
    state.visibilityState = "visible";
    doc.fire("visibilitychange");
    await p;
    expect(done).toBe(true);
    expect(doc.count()).toBe(0);
  });
});
