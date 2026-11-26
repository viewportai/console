import { QueryClient } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { ConsoleApiError, ConsoleClient, type InboxItem, type LiveMessage } from "@viewportai/console/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorState } from "../src/components/kit";
import { SESSION_STATUS, SessionStatus } from "../src/components/status";
import { createClient, isUnauthorized, measureServerOffset, retryDelay, shouldRetry } from "../src/lib/app";
import { LiveHub } from "../src/lib/live";
import { notifyApproval, notifyState, setFavicon, setNotify } from "../src/lib/notify";
import { inboxQuery, loadMoreInbox, qk } from "../src/lib/queries";
import { clearSessionToken, readSessionToken, takeFragmentParams, writeSessionToken } from "../src/lib/session-token";
import { applyTheme, readThemePref, resolveTheme } from "../src/lib/theme";
import { item } from "./fixtures";

afterEach(() => vi.useRealTimers());

/** A live client whose subscriptions yield what the test pushes. */
function fakeLive() {
  const subs: { topic: Record<string, unknown>; push: (m: LiveMessage) => void; end: () => void }[] = [];
  let onClose: (() => void) | undefined;
  const live = {
    subscribe: async (topic: Record<string, unknown>) => {
      const queue: LiveMessage[] = [];
      let wake: (() => void) | undefined;
      let ended = false;
      const sub = {
        topic,
        push: (m: LiveMessage) => {
          queue.push(m);
          wake?.();
        },
        end: () => {
          ended = true;
          wake?.();
        },
      };
      subs.push(sub);
      return {
        id: String(subs.length),
        close: () => sub.end(),
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queue.length) yield queue.shift()!;
            if (ended) return;
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
      };
    },
    close: () => {
      for (const s of subs) s.end();
      onClose?.();
    },
  };
  return {
    subs,
    live,
    client: (fail = 0) => {
      let failures = fail;
      return {
        live: async (o: { onClose?: () => void }) => {
          if (failures-- > 0) throw new Error("refused");
          onClose = o.onClose;
          return live;
        },
      } as unknown as ConsoleClient;
    },
    drop: () => {
      for (const s of subs) s.end();
      onClose?.();
    },
  };
}

describe("the live hub (DESIGN 5.2)", () => {
  it("subscribes to inbox and daemons, applies pushes, and watches sessions", async () => {
    const f = fakeLive();
    const q = new QueryClient();
    const hub = new LiveHub(f.client(), q);
    const announced: string[] = [];
    hub.onNewPending((i) => announced.push(i.key));
    const seen: string[] = [];
    hub.subscribe(() => seen.push(hub.status));
    hub.start();
    await vi.waitFor(() => expect(f.subs.map((s) => s.topic.topic)).toEqual(["inbox", "daemons"]));
    expect(hub.status).toBe("online");
    f.subs[0]!.push({ type: "inbox.updated", item: item({ key: "x" }) });
    await vi.waitFor(() => expect(q.getQueryData<InboxItem[]>(qk.inbox)?.map((i) => i.key)).toEqual(["x"]));
    expect(announced).toEqual(["x"]);
    const got: LiveMessage[] = [];
    const resub = vi.fn();
    const unwatch = hub.watchSession("vpd_a", "ses_1", (m) => got.push(m), resub);
    await vi.waitFor(() => expect(f.subs).toHaveLength(3));
    f.subs[2]!.push({ type: "result", ok: true, data: { latest_seq: 1 } });
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(resub).toHaveBeenCalled();
    unwatch();
    hub.stop();
    expect(seen).toContain("online");
  });

  it("reconnects with backoff after a close and resubscribes", async () => {
    vi.useFakeTimers();
    const f = fakeLive();
    const q = new QueryClient();
    const hub = new LiveHub(f.client(1), q);
    hub.watchSession(
      "vpd_a",
      "ses_1",
      () => {},
      () => {},
    );
    hub.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(2000);
    expect(hub.status).toBe("online");
    expect(f.subs.map((s) => s.topic.topic)).toEqual(["inbox", "daemons", "session"]);
    f.drop();
    expect(hub.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(hub.status).toBe("online");
    hub.stop();
  });
});

describe("queries and the client", () => {
  it("the inbox query stores plain items and the counts and skew beside them", async () => {
    const body = { items: [item({ key: "a" })], counts: { vpd_a: 1 }, clock_skew_ms: { vpd_a: 250 } };
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async () => new Response(JSON.stringify(body))) as never,
    });
    const q = new QueryClient();
    const items = await q.fetchQuery(inboxQuery(client, q));
    expect(items[0]).not.toHaveProperty("approve");
    expect(q.getQueryData(qk.inboxMeta)).toEqual({ counts: { vpd_a: 1 }, clock_skew_ms: { vpd_a: 250 }, next: null });
  });
  it("measures the server offset from /health, and survives a failure", async () => {
    const date = new Date(Date.now() + 60_000).toUTCString();
    const ok = new ConsoleClient({
      url: "http://c.test",
      fetch: (async () => new Response("{}", { headers: { date } })) as never,
    });
    expect(Math.abs((await measureServerOffset(ok)) - 60_000)).toBeLessThan(2_000);
    const down = new ConsoleClient({
      url: "http://c.test",
      fetch: (async () => {
        throw new TypeError("down");
      }) as never,
    });
    expect(await measureServerOffset(down)).toBe(0);
    expect(createClient("vcs_x", "http://c.test").url).toBe("http://c.test");
    expect(createClient(undefined, "http://c.test").url).toBe("http://c.test");
    expect(isUnauthorized(new Error("x"))).toBe(false);
  });
});

describe("browser storage and chrome", () => {
  it("keeps the session token in localStorage only", () => {
    writeSessionToken("vcs_1");
    expect(readSessionToken()).toBe("vcs_1");
    clearSessionToken();
    expect(readSessionToken()).toBeUndefined();
    expect(document.cookie).toBe("");
  });
  it("tolerates storage that throws", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readSessionToken()).toBeUndefined();
    expect(() => writeSessionToken("x")).not.toThrow();
    expect(() => clearSessionToken()).not.toThrow();
    expect(readThemePref()).toBe("system");
    spy.mockRestore();
    vi.restoreAllMocks();
  });
  it("returns no params for an empty fragment", () => {
    expect([...takeFragmentParams({ hash: "", pathname: "/", search: "" } as Location, window.history)]).toEqual([]);
  });
  it("applies light, dark and system themes", () => {
    localStorage.setItem("viewport.console.theme", "dark");
    expect(readThemePref()).toBe("dark");
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("system")).toBe("light"); // jsdom: no matchMedia
    expect(applyTheme("dark")).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--code-lit")).toBe("#e0a866");
    applyTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    localStorage.clear();
  });
  it("sets the favicon and says notifications are unsupported where they are", async () => {
    setFavicon(2);
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href).toMatch(/^data:image\/svg\+xml/);
    setFavicon(0);
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute("href")).toBe("/favicon.svg");
    expect(notifyState()).toBe("unsupported");
    expect(await setNotify(true)).toBe("unsupported");
    expect(() => notifyApproval(item())).not.toThrow();
  });
  it("opt-in browser notifications, plain fields only", async () => {
    const shown: { title: string; body: string }[] = [];
    class FakeNotification {
      static permission = "default";
      static requestPermission = async () => {
        FakeNotification.permission = "granted";
        return "granted";
      };
      onclick: (() => void) | null = null;
      constructor(title: string, o: { body: string }) {
        shown.push({ title, body: o.body });
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    expect(notifyState()).toBe("off");
    expect(await setNotify(true)).toBe("on");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    notifyApproval(item({ action: { tool_name: "Bash", args: {} } }));
    expect(shown).toEqual([{ title: "Approval: Bash", body: "build-box is waiting for an answer." }]);
    expect(await setNotify(false)).toBe("off");
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    vi.unstubAllGlobals();
  });
  it("labels every session status, and an exit code", () => {
    for (const status of Object.keys(SESSION_STATUS)) {
      const { container, unmount } = render(<SessionStatus session={{ status, exit_code: null } as never} />);
      expect(container.textContent).toBe(SESSION_STATUS[status]!.label);
      unmount();
    }
    const { container } = render(<SessionStatus session={{ status: "exited", exit_code: 2 } as never} />);
    expect(container.textContent).toBe("exited 2");
  });
});

describe("rate limits and paging", () => {
  it("retries a 429 gently, a 4xx never, a 5xx or network error a little", () => {
    const limited = new ConsoleApiError(429, "console.rate_limited", "slow down");
    expect(shouldRetry(0, limited)).toBe(true);
    expect(shouldRetry(5, limited)).toBe(false);
    expect(shouldRetry(0, new ConsoleApiError(403, "console.forbidden", "no"))).toBe(false);
    expect(shouldRetry(1, new ConsoleApiError(503, "console.unavailable", "x"))).toBe(true);
    expect(shouldRetry(2, new TypeError("fetch failed"))).toBe(false);
    expect(retryDelay(0)).toBe(1000);
    expect(retryDelay(10)).toBe(15_000);
  });
  it("shows a 429 as a calm busy state with a retry, not an error", () => {
    let retried = 0;
    const { container, getByText } = render(
      <ErrorState error={new ConsoleApiError(429, "console.rate_limited", "x")} retry={() => retried++} />,
    );
    expect(container.querySelector('[data-state="rate-limited"]')).toBeTruthy();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    getByText("Try now").click();
    expect(retried).toBe(1);
  });
  it("loads older inbox items with the next cursor and merges them", async () => {
    const seen: string[] = [];
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async (input: RequestInfo | URL) => {
        seen.push(new URL(String(input)).search);
        return new Response(
          JSON.stringify({
            items: [item({ key: "old", status: "approved" }), item({ key: "a" })],
            next: null,
            counts: {},
            clock_skew_ms: {},
          }),
        );
      }) as never,
    });
    const q = new QueryClient();
    q.setQueryData(qk.inbox, [item({ key: "a" })]);
    await loadMoreInbox(client, q); // no cursor: nothing to load
    expect(seen).toEqual([]);
    q.setQueryData(qk.inboxMeta, { counts: {}, clock_skew_ms: {}, next: "c1" });
    await loadMoreInbox(client, q);
    expect(seen).toEqual(["?limit=500&after=c1"]);
    expect(q.getQueryData<InboxItem[]>(qk.inbox)?.map((i) => i.key)).toEqual(["a", "old"]);
    expect(q.getQueryData<{ next: string | null }>(qk.inboxMeta)?.next).toBeNull();
  });
});
