import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RouteError } from "../src/app/StaleBuild";
import {
  importWithReload,
  installPreloadErrorHandler,
  isChunkError,
  reloadOnce,
  StaleBuildError,
} from "../src/lib/stale-build";

function deps(now = 1_000_000) {
  const store = new Map<string, string>();
  const reload = vi.fn();
  return {
    reload,
    store,
    deps: {
      storage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
      reload,
      now: () => now,
    },
  };
}

const stale = new TypeError(
  "Failed to fetch dynamically imported module: http://127.0.0.1:7071/assets/SessionPage-x.js",
);

describe("a Console rebuilt under an open tab", () => {
  it("recognizes stale chunk errors and nothing else", () => {
    expect(isChunkError(stale)).toBe(true);
    expect(isChunkError(new Error("Importing a module script failed."))).toBe(true);
    expect(isChunkError(new StaleBuildError())).toBe(true);
    expect(isChunkError(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkError("plain")).toBe(false);
  });

  it("reloads once, then refuses inside the window, then allows again later", () => {
    const a = deps();
    expect(reloadOnce(a.deps)).toBe(true);
    expect(a.reload).toHaveBeenCalledTimes(1);
    expect(reloadOnce(a.deps)).toBe(false);
    expect(a.reload).toHaveBeenCalledTimes(1);
    const later = { ...a.deps, now: () => 1_000_000 + 60_000 };
    expect(reloadOnce(later)).toBe(true);
  });

  it("never loops when storage is unavailable or throws", () => {
    const reload = vi.fn();
    expect(reloadOnce({ storage: undefined, reload, now: () => 0 })).toBe(false);
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
    };
    expect(reloadOnce({ storage: throwing, reload, now: () => 0 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("a lazy import that fails on a stale chunk reloads; a second failure becomes StaleBuildError", async () => {
    const a = deps();
    const pending = importWithReload(() => Promise.reject(stale), a.deps)();
    await Promise.resolve();
    expect(a.reload).toHaveBeenCalledTimes(1);
    void pending; // never settles: the page is reloading
    await expect(importWithReload(() => Promise.reject(stale), a.deps)()).rejects.toBeInstanceOf(StaleBuildError);
    await expect(importWithReload(() => Promise.reject(new Error("boom")), a.deps)()).rejects.toThrow("boom");
    await expect(importWithReload(() => Promise.resolve(42), a.deps)()).resolves.toBe(42);
  });

  it("handles vite:preloadError the same way", () => {
    const a = deps();
    const off = installPreloadErrorHandler(window, a.deps);
    const first = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    const second = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    off();
  });

  it("shows the clear message with a Reload button, and other errors plainly", () => {
    const { unmount } = render(<RouteError error={new StaleBuildError()} />);
    expect(screen.getByText("Console was updated. Reload to continue.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Reload/ })).toBeTruthy();
    unmount();
    render(<RouteError error={new Error("boom")} />);
    expect(screen.getByRole("alert").textContent).toContain("boom");
  });
});
