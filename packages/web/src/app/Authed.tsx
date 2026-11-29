import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import type { InboxItem } from "@viewportai/console/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ErrorState } from "../components/kit";
import {
  type AppContextValue,
  AppProvider,
  createClient,
  isUnauthorized,
  measureServerOffset,
  permissionsOf,
  useApp,
} from "../lib/app";
import { LiveProvider } from "../lib/live";
import { notifyApproval } from "../lib/notify";
import { inboxQuery, qk } from "../lib/queries";
import { clearSessionToken, readSessionToken } from "../lib/session-token";
import { Shell } from "./Shell";

/**
 * Everything behind sign-in. Local mode carries the bearer session from `localStorage`; proxy mode needs none (the
 * proxy proves identity). A 401 sends the browser to `/login`, keeping where it was going.
 */
export function Authed() {
  const [token, setToken] = useState(readSessionToken);
  const client = useMemo(() => createClient(token), [token]);
  const queries = useQueryClient();
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.href });
  const me = useQuery({
    queryKey: [...qk.me, token ?? null],
    // With a bearer session, /me (a 401 means it expired). Without one (signed out, or a proxy proves identity),
    // the session probe, which never answers 401: a signed-out visit leaves no failed request in the console.
    queryFn: async () => {
      if (token) return client.me();
      const session = await client.session();
      return session.signed_in && session.me ? session.me : null;
    },
    retry: false,
    staleTime: 60_000,
  });
  const offset = useQuery({
    queryKey: ["server-offset"],
    queryFn: () => measureServerOffset(client),
    enabled: Boolean(me.data),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const signOut = useCallback(async () => {
    await client.logout().catch(() => undefined);
    clearSessionToken();
    setToken(undefined);
    queries.clear();
    await navigate({ to: "/login" });
  }, [client, navigate, queries]);

  // A 401 anywhere (an expired or revoked session) ends the session the same way.
  useEffect(() => {
    return queries.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error" && isUnauthorized(event.action.error)) {
        clearSessionToken();
        void navigate({ to: "/login", search: { next: window.location.pathname } });
      }
    });
  }, [queries, navigate]);

  const value: AppContextValue | undefined = useMemo(
    () =>
      me.data
        ? { client, me: me.data, perms: permissionsOf(me.data), serverOffsetMs: offset.data ?? 0, signOut }
        : undefined,
    [client, me.data, offset.data, signOut],
  );

  if (me.data === null || (me.error && isUnauthorized(me.error))) {
    clearSessionToken();
    return <Navigate to="/login" search={{ next: path === "/" ? undefined : path }} />;
  }
  if (me.error)
    return (
      <div className="mx-auto max-w-lg p-6 pt-24">
        <ErrorState error={me.error} retry={() => void me.refetch()} />
      </div>
    );
  if (!value) return <BootSplash />;
  return (
    <AppProvider value={value}>
      <LiveProvider client={client} onNewPending={(item: InboxItem) => notifyApproval(item)}>
        <HomeRedirect />
        <Shell />
      </LiveProvider>
    </AppProvider>
  );
}

/** Home is Inbox when something is pending, else Sessions (DESIGN 9.1). */
function HomeRedirect() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const queries = useQueryClient();
  const navigate = useNavigate();
  const { client } = useApp();
  const inbox = useQuery({ ...inboxQuery(client, queries), enabled: path === "/" });
  useEffect(() => {
    if (path !== "/" || !inbox.data) return;
    const pending = inbox.data.some((i) => i.status === "pending");
    void navigate({ to: pending ? "/inbox" : "/sessions", replace: true });
  }, [path, inbox.data, navigate]);
  return null;
}

function BootSplash() {
  return (
    <div className="grid min-h-dvh place-items-center" aria-busy="true">
      <div className="flex items-center gap-2 text-sm text-muted">
        <span className="dot" data-tone="muted" data-pulse />
        Connecting to Console
      </div>
    </div>
  );
}
