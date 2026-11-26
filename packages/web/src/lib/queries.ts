import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type {
  CacheCursor,
  ConsoleClient,
  DaemonView,
  InboxItem,
  RunListItem,
  SessionView,
  SourceView,
} from "@viewportai/console/client";
import { upsertItem } from "../features/inbox/model";

/** Recent `session.updated` pushes, kept briefly so a list read that raced them can include them. */
const recentSessions = new Map<string, { session: SessionView; at: number }>();
const RECENT_MS = 60_000;

export function rememberSession(session: SessionView, now = Date.now()): void {
  recentSessions.set(`${session.daemon_id}/${session.id}`, { session, at: now });
  for (const [k, v] of recentSessions) if (now - v.at > RECENT_MS) recentSessions.delete(k);
}

/** A fetched list plus any recent push it lacks or holds an older copy of (`last_seq` never decreases). */
export function mergeRecentSessions(list: readonly SessionView[], now = Date.now()): SessionView[] {
  const out = [...list];
  for (const { session, at } of recentSessions.values()) {
    if (now - at > RECENT_MS) continue;
    const i = out.findIndex((s) => s.daemon_id === session.daemon_id && s.id === session.id);
    if (i === -1) out.unshift(session);
    else if (out[i]!.last_seq < session.last_seq) out[i] = session;
  }
  return out;
}

/** Recent `inbox.updated` pushes, for the same reason. */
const recentItems = new Map<string, { item: InboxItem; at: number }>();

export function rememberItem(item: InboxItem, now = Date.now()): void {
  recentItems.set(item.key, { item, at: now });
  for (const [k, v] of recentItems) if (now - v.at > RECENT_MS) recentItems.delete(k);
}

/** A fetched inbox plus recent pushes: added when missing, applied when they are not a step back. */
export function mergeRecentItems(list: readonly InboxItem[], now = Date.now()): InboxItem[] {
  let out = [...list];
  for (const { item, at } of recentItems.values()) if (now - at <= RECENT_MS) out = upsertItem(out, item);
  return out;
}

export function forgetRecent(): void {
  recentSessions.clear();
  recentItems.clear();
}

/** Query keys, one place. Lists that live updates touch are written by `applyLiveMessage`. */
export const qk = {
  me: ["me"] as const,
  inbox: ["inbox"] as const,
  inboxMeta: ["inbox-meta"] as const,
  inboxItem: (key: string) => ["inbox-item", key] as const,
  daemons: ["daemons"] as const,
  daemon: (id: string) => ["daemon", id] as const,
  sessions: (filters: Record<string, string | undefined>) => ["sessions", filters] as const,
  session: (daemonId: string, sessionId: string) => ["session", daemonId, sessionId] as const,
  sources: ["sources"] as const,
  runs: (filters: Record<string, string | undefined>) => ["runs", filters] as const,
  run: (sourceId: string, id: string, tenant?: string) => ["run", sourceId, id, tenant ?? null] as const,
  receipts: (sourceId: string, filters: Record<string, string | number | undefined>) =>
    ["receipts", sourceId, filters] as const,
  verify: (sourceId: string, tenant?: string) => ["verify", sourceId, tenant ?? null] as const,
  tokens: ["tokens"] as const,
  users: ["users"] as const,
  identity: ["identity"] as const,
  doctor: ["doctor"] as const,
};

export interface InboxMeta {
  counts: Record<string, number>;
  clock_skew_ms: Record<string, number>;
  /** The cursor for older items beyond the first page (pass it back as `after`), or null. */
  next?: string | null;
}

const plain = (items: readonly (InboxItem & { approve?: unknown; deny?: unknown })[]): InboxItem[] =>
  items.map(({ approve: _a, deny: _d, ...item }) => item as InboxItem);

/** Load the next page of the inbox into the cache (older decided items for "Recent"). */
export async function loadMoreInbox(client: ConsoleClient, queries: QueryClient): Promise<void> {
  const meta = queries.getQueryData<InboxMeta>(qk.inboxMeta);
  if (!meta?.next) return;
  const page = await client.inbox.query({ limit: 500, after: meta.next });
  queries.setQueryData<InboxItem[]>(qk.inbox, (old) => {
    const known = new Set((old ?? []).map((i) => i.key));
    return [...(old ?? []), ...plain(page.items).filter((i) => !known.has(i.key))];
  });
  queries.setQueryData<InboxMeta>(qk.inboxMeta, { ...meta, next: page.next });
}

export const inboxQuery = (client: ConsoleClient, queries: QueryClient) =>
  queryOptions({
    queryKey: qk.inbox,
    queryFn: async (): Promise<InboxItem[]> => {
      const page = await client.inbox.query({ limit: 1000 });
      queries.setQueryData<InboxMeta>(qk.inboxMeta, {
        counts: page.counts,
        clock_skew_ms: page.clock_skew_ms,
        next: page.next,
      });
      // Plain data in the cache; answers bind through `client.inbox.bind` at the moment of answering. Pushes that
      // arrived during the read are merged in, so none is overwritten by the older snapshot.
      return mergeRecentItems(plain(page.items));
    },
    staleTime: 30_000,
  });

export const daemonsQuery = (client: ConsoleClient) =>
  queryOptions({
    queryKey: qk.daemons,
    queryFn: (): Promise<DaemonView[]> => client.daemons.list(),
    staleTime: 15_000,
  });

export const sessionsQuery = (
  client: ConsoleClient,
  filters: { daemon_id?: string; status?: string; tenant?: string },
) =>
  queryOptions({
    queryKey: qk.sessions(filters),
    // Pushes that arrive while the list is being read are merged into the result, so a session created during
    // the fetch is never lost between the read and the live update.
    queryFn: async () => {
      const page = (await client.sessions.list({ ...filters, limit: 200 })) as {
        sessions: SessionView[];
        more: boolean;
      };
      return { ...page, sessions: mergeRecentSessions(page.sessions) };
    },
    staleTime: 15_000,
  });

export const sessionQuery = (client: ConsoleClient, daemonId: string, sessionId: string) =>
  queryOptions({
    queryKey: qk.session(daemonId, sessionId),
    queryFn: (): Promise<{ session: SessionView; cursor: CacheCursor }> => client.sessions.get(daemonId, sessionId),
  });

export const sourcesQuery = (client: ConsoleClient) =>
  queryOptions({
    queryKey: qk.sources,
    queryFn: (): Promise<SourceView[]> => client.sources.list(),
    staleTime: 30_000,
  });

export const runsQuery = (client: ConsoleClient, filters: { source_id?: string; tenant?: string; status?: string }) =>
  queryOptions({
    queryKey: qk.runs(filters),
    queryFn: (): Promise<RunListItem[]> => client.runs.list({ ...filters, limit: 200 }),
    staleTime: 15_000,
  });
