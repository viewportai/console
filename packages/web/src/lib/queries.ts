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
}

export const inboxQuery = (client: ConsoleClient, queries: QueryClient) =>
  queryOptions({
    queryKey: qk.inbox,
    queryFn: async (): Promise<InboxItem[]> => {
      const page = await client.inbox.query({ limit: 1000 });
      queries.setQueryData<InboxMeta>(qk.inboxMeta, { counts: page.counts, clock_skew_ms: page.clock_skew_ms });
      // Plain data in the cache; answers bind through `client.inbox.bind` at the moment of answering.
      return page.items.map(({ approve: _a, deny: _d, ...item }) => item as InboxItem);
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
    queryFn: () =>
      client.sessions.list({ ...filters, limit: 200 }) as Promise<{ sessions: SessionView[]; more: boolean }>,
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
