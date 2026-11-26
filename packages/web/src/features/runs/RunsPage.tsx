import { RiPlayList2Line } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { CaseTimeline, type Trajectory } from "@viewportai/evals-viewer";
import { useMemo } from "react";
import { useTenant } from "../../app/tenant";
import {
  Empty,
  ErrorState,
  PageHeader,
  Pill,
  SectionTitle,
  Skeleton,
  SkeletonRows,
  type Tone,
} from "../../components/kit";
import { Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { qk, runsQuery, sourcesQuery } from "../../lib/queries";
import { formatDuration, formatTime, relativeTime } from "../../lib/time";

const RUN_TONE: Record<string, Tone> = {
  running: "ok",
  suspended: "warn",
  completed: "muted",
  failed: "danger",
  interrupted: "warn",
};

export const RUN_STATUSES = ["running", "suspended", "completed", "failed", "interrupted"] as const;

/** Stored runs from trajectory stores (DESIGN 5.5): durable, multi-episode, read-only. */
export function RunsPage() {
  const { client } = useApp();
  const search = useSearch({ from: "/runs" });
  const tenant = useTenant();
  const navigate = useNavigate({ from: "/runs" });
  const sources = useQuery(sourcesQuery(client));
  const trajSources = (sources.data ?? []).filter((s) => s.kind === "trajectories");
  const runs = useQuery({
    ...runsQuery(client, {
      ...(search.source ? { source_id: search.source } : {}),
      ...(search.status ? { status: search.status } : {}),
      ...(tenant ? { tenant } : {}),
    }),
    enabled: trajSources.length > 0,
  });
  const sourceName = (id: string) => trajSources.find((s) => s.id === id)?.name ?? id;
  const set = (patch: Record<string, string | undefined>) =>
    void navigate({ search: (p) => ({ ...p, ...patch }), replace: true });

  return (
    <div>
      <PageHeader
        title="Runs"
        meta={<span>Agent runs read from trajectory stores, with every episode stitched into one view.</span>}
      />
      {trajSources.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 md:px-6">
          <select
            className="field h-8 w-auto pr-8"
            value={search.source ?? ""}
            onChange={(e) => set({ source: e.target.value || undefined })}
            aria-label="Source"
          >
            <option value="">All stores</option>
            {trajSources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select
            className="field h-8 w-auto pr-8"
            value={search.status ?? ""}
            onChange={(e) => set({ status: e.target.value || undefined })}
            aria-label="Status"
          >
            <option value="">Any status</option>
            {RUN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      )}
      {sources.isPending ? (
        <SkeletonRows />
      ) : trajSources.length === 0 ? (
        <Empty icon={<RiPlayList2Line size={18} />} title="No trajectory stores">
          Register a trajectory store to see durable runs that span processes and episodes: add a source of kind{" "}
          <span className="font-mono text-[12px] text-ink">trajectories</span> in{" "}
          <Link
            to="/settings/$section"
            params={{ section: "sources" }}
            className="text-ink underline underline-offset-4"
          >
            Settings
          </Link>
          , or under <span className="font-mono text-[12px] text-ink">sources:</span> in console.yaml.
        </Empty>
      ) : runs.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={runs.error} retry={() => void runs.refetch()} />
        </div>
      ) : runs.isPending ? (
        <SkeletonRows />
      ) : (runs.data ?? []).length === 0 ? (
        <Empty icon={<RiPlayList2Line size={18} />} title="No runs match" />
      ) : (
        <div className="overflow-x-auto">
          <table className="vt min-w-[720px]" data-testid="runs-table">
            <thead>
              <tr>
                <th className="pl-4 md:pl-6">Run</th>
                <th>Status</th>
                <th>Episodes</th>
                <th>Tenant</th>
                <th>Store</th>
                <th className="pr-4 text-right md:pr-6">Last activity</th>
              </tr>
            </thead>
            <tbody>
              {runs.data!.map((r) => (
                <tr
                  key={`${r.source_id}/${r.tenant}/${r.trajectory_id}`}
                  data-link
                  onClick={() =>
                    void navigate({
                      to: "/runs/$sourceId/$trajectoryId",
                      params: { sourceId: r.source_id, trajectoryId: r.trajectory_id },
                    })
                  }
                >
                  <td className="pl-4 md:pl-6">
                    <Link
                      to="/runs/$sourceId/$trajectoryId"
                      params={{ sourceId: r.source_id, trajectoryId: r.trajectory_id }}
                      className="font-mono text-[12.5px]"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Visible text={r.trajectory_id} />
                    </Link>
                  </td>
                  <td>
                    <Pill tone={RUN_TONE[r.status] ?? "muted"}>{r.status}</Pill>
                  </td>
                  <td className="font-mono">{r.episodes}</td>
                  <td className="font-mono text-[12px] text-muted">
                    {r.tenant ? <Visible text={r.tenant} /> : "none"}
                  </td>
                  <td className="text-muted">
                    <Visible text={sourceName(r.source_id)} />
                  </td>
                  <td className="pr-4 text-right text-muted md:pr-6">{relativeTime(r.last_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface EpisodeAttr {
  id: string;
  started_at?: string;
  ended_at?: string;
  status?: string;
  active_ms?: number;
  segments?: { id: string; status?: string; recovery_of?: string; attributes?: Record<string, unknown> }[];
}

/** Where a segment ran, from the pinned attribute names (shared with the evals viewer's episode bands). */
export function whereItRan(attributes: Record<string, unknown> | undefined): string {
  if (!attributes) return "";
  const parts = [
    attributes["host.name"] && `host ${String(attributes["host.name"])}`,
    attributes["process.pid"] !== undefined && `pid ${String(attributes["process.pid"])}`,
    attributes["viewport.durable.workflow_id"] && `workflow ${String(attributes["viewport.durable.workflow_id"])}`,
    attributes["viewport.durable.step_id"] && `step ${String(attributes["viewport.durable.step_id"])}`,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function RunDetailPage() {
  const { sourceId, trajectoryId } = useParams({ from: "/runs/$sourceId/$trajectoryId" });
  const tenant = useTenant();
  const { client } = useApp();
  const run = useQuery({
    queryKey: qk.run(sourceId, trajectoryId, tenant),
    queryFn: () => client.runs.get(sourceId, trajectoryId, tenant ? { tenant } : {}),
    refetchInterval: (q) => (q.state.data?.status === "running" ? 3000 : false),
  });
  const attrs = (run.data?.trajectory.attributes ?? {}) as { episodes?: EpisodeAttr[]; active_ms?: number };
  const elapsed = run.data ? Date.parse(run.data.last_at) - Date.parse(run.data.started_at) : null;
  const episodes = useMemo(() => attrs.episodes ?? [], [attrs.episodes]);

  return (
    <div>
      <PageHeader
        crumbs={
          <>
            <Link to="/runs" className="hover:text-ink">
              Runs
            </Link>
            <span className="text-faint">/</span>
            <span className="truncate font-mono text-[12.5px]">{sourceId}</span>
          </>
        }
        title={
          <span className="font-mono">
            <Visible text={trajectoryId} />
          </span>
        }
        meta={
          run.data && (
            <>
              <Pill tone={RUN_TONE[run.data.status] ?? "muted"}>{run.data.status}</Pill>
              <span>{run.data.episodes} episodes</span>
              {run.data.tenant && <span className="font-mono text-[12.5px]">tenant {run.data.tenant}</span>}
              <span>{formatDuration(elapsed) || "0 ms"} from first to last event</span>
            </>
          )
        }
      />
      {run.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={run.error} />
        </div>
      ) : !run.data ? (
        <div className="space-y-3 p-6">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : (
        <div className="grid min-h-[calc(100dvh-52px-120px)] gap-6 bg-bg p-4 md:p-6 xl:grid-cols-[minmax(0,1fr)_300px]">
          <div className="min-w-0" data-testid="run-timeline">
            <CaseTimeline
              trajectory={run.data.trajectory as unknown as Trajectory}
              live={run.data.status === "running"}
            />
          </div>
          <aside className="min-w-0 space-y-3">
            <SectionTitle>Episodes</SectionTitle>
            {episodes.length === 0 ? (
              <p className="text-sm text-muted">One episode, one process.</p>
            ) : (
              episodes.map((ep, i) => (
                <div key={ep.id} className="rounded-md border border-border bg-surface" data-testid="episode">
                  <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2">
                    <span className="text-[13px] font-medium">Episode {i + 1}</span>
                    <span className="font-mono text-[11.5px] text-muted">{ep.id}</span>
                  </div>
                  <div className="space-y-1 px-3.5 py-2.5 text-[12.5px]">
                    <p>
                      {formatTime(ep.started_at)}
                      <span className="text-faint"> to </span>
                      {ep.ended_at ? formatTime(ep.ended_at) : "still open"}
                    </p>
                    {ep.active_ms !== undefined && <p className="text-muted">active {formatDuration(ep.active_ms)}</p>}
                  </div>
                  <ul className="border-t border-border">
                    {(ep.segments ?? []).map((seg) => (
                      <li key={seg.id} className="border-t border-border px-3.5 py-2 first:border-t-0">
                        <p className="flex items-center gap-2 text-[12px]">
                          <span className={seg.recovery_of ? "font-medium text-warning-ink" : "text-muted"}>
                            {seg.recovery_of ? "recovery" : "segment"}
                          </span>
                          <span className="min-w-0 truncate font-mono text-[11.5px]" title={seg.id}>
                            {seg.id}
                          </span>
                        </p>
                        <p className="mt-0.5 text-[11.5px] text-muted">
                          {seg.status}
                          {whereItRan(seg.attributes) ? ` · ${whereItRan(seg.attributes)}` : ""}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
