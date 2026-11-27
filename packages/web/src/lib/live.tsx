import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type {
  ConsoleClient,
  DaemonView,
  InboxItem,
  LiveClient,
  LiveMessage,
  SessionView,
} from "@viewportai/console/client";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { upsertItem } from "../features/inbox/model";
import { qk, rememberItem, rememberSession } from "./queries";

/**
 * One WebSocket per tab (`/api/v1/live`, DESIGN 5.2), authenticated with a single-use ticket. The inbox and daemons
 * topics stay subscribed for the whole session and write straight into the query cache; session topics are opened
 * by the screens that show a session. On close it reconnects with backoff, resubscribes, and refetches what a gap
 * may have missed.
 */
export type LiveStatus = "connecting" | "online" | "reconnecting";

type SessionListener = (message: LiveMessage) => void;
interface SessionWatch {
  daemon_id: string;
  session_id: string;
  listener: SessionListener;
  onResubscribe: () => void;
  close?: () => void;
}

export class LiveHub {
  status: LiveStatus = "connecting";
  #live: LiveClient | undefined;
  #stopped = false;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Set<() => void>();
  #sessions = new Set<SessionWatch>();
  #onNewPending: ((item: InboxItem) => void) | undefined;

  constructor(
    private readonly client: ConsoleClient,
    private readonly queries: QueryClient,
  ) {}

  onNewPending(fn: (item: InboxItem) => void) {
    this.#onNewPending = fn;
  }

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };

  #set(status: LiveStatus) {
    this.status = status;
    for (const fn of this.#listeners) fn();
  }

  start() {
    this.#stopped = false;
    void this.#connect();
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#live?.close();
    this.#live = undefined;
  }

  async #connect() {
    if (this.#stopped) return;
    try {
      const live = await this.client.live({ onClose: () => this.#closed(live) });
      if (this.#stopped) {
        live.close();
        return;
      }
      this.#live = live;
      const reconnecting = this.#attempt > 0;
      this.#attempt = 0;
      this.#set("online");
      void this.#pump(await live.subscribe({ topic: "inbox" }));
      void this.#pump(await live.subscribe({ topic: "daemons" }));
      for (const watch of this.#sessions) void this.#openSession(watch);
      // Anything pushed while disconnected is refetched (lists are cheap; session streams refill their holes).
      if (reconnecting) void this.queries.invalidateQueries();
    } catch {
      this.#retry();
    }
  }

  #closed(live: LiveClient) {
    if (this.#live !== live) return;
    this.#live = undefined;
    for (const watch of this.#sessions) watch.close = undefined;
    this.#retry();
  }

  #retry() {
    if (this.#stopped) return;
    this.#set("reconnecting");
    // Full jitter, 1 s to 30 s.
    const cap = Math.min(30_000, 1000 * 2 ** this.#attempt++);
    this.#timer = setTimeout(() => void this.#connect(), Math.max(500, Math.random() * cap));
  }

  async #pump(sub: AsyncIterable<LiveMessage>) {
    for await (const message of sub) this.#apply(message);
  }

  /** Apply a pushed message to the query cache. Exported for tests through `applyLiveMessage`. */
  #apply(message: LiveMessage) {
    applyLiveMessage(this.queries, message, this.#onNewPending);
  }

  /** Watch one session's events while a screen shows it. Returns the unwatch function. */
  watchSession(daemon_id: string, session_id: string, listener: SessionListener, onResubscribe: () => void) {
    const watch: SessionWatch = { daemon_id, session_id, listener, onResubscribe };
    this.#sessions.add(watch);
    if (this.#live) void this.#openSession(watch);
    return () => {
      this.#sessions.delete(watch);
      watch.close?.();
    };
  }

  async #openSession(watch: SessionWatch) {
    const live = this.#live;
    if (!live) return;
    try {
      // `after_seq` is the browser's own contiguous point, so a resubscribe replays only what it lacks.
      watch.onResubscribe();
      const sub = await live.subscribe({ topic: "session", daemon_id: watch.daemon_id, session_id: watch.session_id });
      if (!this.#sessions.has(watch)) {
        sub.close();
        return;
      }
      watch.close = () => sub.close();
      for await (const message of sub) watch.listener(message);
    } catch {
      // The socket closed; the reconnect resubscribes.
    }
  }
}

/** How a live message changes the cached lists (inbox, daemons, sessions). */
export function applyLiveMessage(
  queries: QueryClient,
  message: LiveMessage,
  onNewPending?: (item: InboxItem) => void,
): void {
  if (message.type === "result" && message.ok && message.data) {
    const data = message.data as { items?: InboxItem[]; daemons?: DaemonView[] };
    if (data.items) {
      // Remembered like pushes: an inbox read that started before this result cannot overwrite it.
      for (const item of data.items) rememberItem(item);
    }
    if (data.items)
      queries.setQueryData<InboxItem[]>(qk.inbox, (old) => {
        let list = old ?? [];
        for (const item of data.items!) list = upsertItem(list, item);
        return list;
      });
    if (data.daemons) {
      queries.setQueryData(qk.daemons, data.daemons);
      // The daemons topic carries session pushes from now on; reconcile the lists read before it was active.
      void queries.invalidateQueries({ queryKey: ["sessions"] });
    }
    return;
  }
  if (message.type === "inbox.updated") {
    rememberItem(message.item);
    const before = queries.getQueryData<InboxItem[]>(qk.inbox);
    const known = before?.find((i) => i.key === message.item.key);
    queries.setQueryData<InboxItem[]>(qk.inbox, (old) => upsertItem(old ?? [], message.item));
    if (!known && message.item.status === "pending") onNewPending?.(message.item);
    return;
  }
  if (message.type === "daemon.updated") {
    const daemon = message.daemon as DaemonView & { removed?: boolean };
    queries.setQueryData<DaemonView[]>(qk.daemons, (old) => {
      const list = old ?? [];
      if (daemon.removed) return list.filter((d) => d.daemon_id !== daemon.daemon_id);
      const i = list.findIndex((d) => d.daemon_id === daemon.daemon_id);
      if (i === -1) return [...list, daemon];
      const copy = [...list];
      copy[i] = daemon;
      return copy;
    });
    if (!daemon.removed) queries.setQueryData(qk.daemon(daemon.daemon_id), daemon);
    return;
  }
  if (message.type === "session.updated") {
    const session: SessionView = { ...message.session, daemon_id: message.daemon_id };
    rememberSession(session);
    queries.setQueriesData<{ sessions: SessionView[]; more: boolean }>({ queryKey: ["sessions"] }, (old) => {
      if (!old) return old;
      const i = old.sessions.findIndex((s) => s.daemon_id === session.daemon_id && s.id === session.id);
      if (i === -1) return { ...old, sessions: [session, ...old.sessions] };
      // `last_seq` never decreases (wire 3.6): a stale copy never replaces a newer one.
      if (old.sessions[i]!.last_seq > session.last_seq) return old;
      const copy = [...old.sessions];
      copy[i] = session;
      return { ...old, sessions: copy };
    });
    queries.setQueryData<{ session: SessionView }>(qk.session(session.daemon_id, session.id), (old) =>
      old && old.session.last_seq > session.last_seq ? old : old ? { ...old, session } : old,
    );
  }
}

const LiveContext = createContext<LiveHub | null>(null);

export function LiveProvider({
  client,
  children,
  onNewPending,
}: {
  client: ConsoleClient;
  children: ReactNode;
  onNewPending?: (item: InboxItem) => void;
}) {
  const queries = useQueryClient();
  const hub = useMemo(() => new LiveHub(client, queries), [client, queries]);
  const pendingRef = useRef(onNewPending);
  pendingRef.current = onNewPending;
  useEffect(() => {
    hub.onNewPending((item) => pendingRef.current?.(item));
    hub.start();
    return () => hub.stop();
  }, [hub]);
  return <LiveContext.Provider value={hub}>{children}</LiveContext.Provider>;
}

export function useLive(): LiveHub {
  const hub = useContext(LiveContext);
  if (!hub) throw new Error("useLive outside LiveProvider");
  return hub;
}

export function useLiveStatus(): LiveStatus {
  const hub = useLive();
  return useSyncExternalStore(hub.subscribe, () => hub.status);
}
