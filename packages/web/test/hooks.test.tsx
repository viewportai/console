import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen } from "@testing-library/react";
import { ConsoleClient } from "@viewportai/console/client";
import { describe, expect, it, vi } from "vitest";
import { useSessionStream } from "../src/features/sessions/stream";
import { AppProvider, permissionsOf, useApp } from "../src/lib/app";
import { LiveProvider, useLive, useLiveStatus } from "../src/lib/live";
import { daemonsQuery, runsQuery, sessionQuery, sessionsQuery, sourcesQuery } from "../src/lib/queries";
import { useTheme } from "../src/lib/theme";
import { me } from "./render";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

describe("query options call the typed client", () => {
  it("lists daemons, sessions, one session, sources and runs", async () => {
    const seen: string[] = [];
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/daemons") return json({ daemons: [] });
        if (url.pathname === "/api/v1/sessions") return json({ sessions: [], more: false });
        if (url.pathname === "/api/v1/sources") return json({ sources: [] });
        if (url.pathname === "/api/v1/runs") return json({ runs: [] });
        return json({ session: { id: "ses_1" }, cursor: {} });
      }) as never,
    });
    const q = new QueryClient();
    await q.fetchQuery(daemonsQuery(client));
    await q.fetchQuery(sessionsQuery(client, { tenant: "acme" }));
    await q.fetchQuery(sessionQuery(client, "vpd_a", "ses_1"));
    await q.fetchQuery(sourcesQuery(client));
    await q.fetchQuery(runsQuery(client, { status: "failed" }));
    expect(seen).toEqual([
      "/api/v1/daemons",
      "/api/v1/sessions?tenant=acme&limit=200",
      "/api/v1/daemons/vpd_a/sessions/ses_1",
      "/api/v1/sources",
      "/api/v1/runs?status=failed&limit=200",
    ]);
  });
});

function Probe({ client }: { client: ConsoleClient }) {
  const status = useLiveStatus();
  const stream = useSessionStream(client, useLive(), "vpd_a", "ses_1");
  return (
    <p>
      {status}:{stream.records.length}:{useApp().me.role}
    </p>
  );
}

describe("providers and hooks", () => {
  it("useApp needs its provider", () => {
    expect(() => renderHook(() => useApp())).toThrow(/AppProvider/);
    expect(() => renderHook(() => useLive())).toThrow(/LiveProvider/);
  });

  it("LiveProvider starts one hub, reports its status, and a session stream reads history", async () => {
    const client = new ConsoleClient({
      url: "http://c.test",
      token: "t",
      fetch: (async () =>
        json({
          events: [
            { session_id: "ses_1", seq: 1, at: "x", event: { type: "status", status: "running", previous: null } },
          ],
          more: false,
          cursor: { latest_seq: 1, compacted: 0 },
        })) as never,
      WebSocket: undefined,
    });
    vi.spyOn(client, "live").mockRejectedValue(new Error("no socket in tests"));
    const q = new QueryClient();
    const value = {
      client,
      me: me("viewer"),
      perms: permissionsOf(me("viewer")),
      serverOffsetMs: 0,
      signOut: async () => {},
    };
    render(
      <QueryClientProvider client={q}>
        <AppProvider value={value}>
          <LiveProvider client={client}>
            <Probe client={client} />
          </LiveProvider>
        </AppProvider>
      </QueryClientProvider>,
    );
    await vi.waitFor(() => expect(screen.getByText(/reconnecting:1:viewer/)).toBeTruthy());
  });

  it("useTheme persists the choice and applies it", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.pref).toBe("system");
    act(() => result.current.setPref("dark"));
    expect(result.current.mode).toBe("dark");
    expect(localStorage.getItem("viewport.console.theme")).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    act(() => result.current.setPref("light"));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    localStorage.clear();
  });

  it("useTheme follows the system when asked and matchMedia exists", () => {
    const listeners: (() => void)[] = [];
    let dark = true;
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: dark && q.includes("dark"),
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
      removeEventListener: () => {},
    }));
    const { result, unmount } = renderHook(() => useTheme());
    expect(result.current.mode).toBe("dark");
    dark = false;
    act(() => {
      for (const fn of listeners) fn();
    });
    expect(result.current.mode).toBe("light");
    unmount();
    vi.unstubAllGlobals();
  });
});
