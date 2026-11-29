import { RiAddLine, RiSearchLine, RiTerminalBoxLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { DaemonView, SessionView } from "@viewportai/console/client";
import { useMemo } from "react";
import { useTenant } from "../../app/tenant";
import { Empty, ErrorState, PageHeader, Pill, SkeletonRows } from "../../components/kit";
import { SessionStatus } from "../../components/status";
import { Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { useNow } from "../../lib/hooks";
import { daemonsQuery, sessionsQuery } from "../../lib/queries";
import { relativeTime } from "../../lib/time";
import { visibleText } from "../../lib/visible";
import { Button } from "../../ui/button";

export const STATUS_FILTERS: { value: string; label: string; statuses?: string }[] = [
  { value: "", label: "Any status" },
  { value: "live", label: "Live", statuses: "starting,running,waiting_input,waiting_approval" },
  { value: "waiting_approval", label: "Waiting for approval", statuses: "waiting_approval" },
  { value: "waiting_input", label: "Waiting for input", statuses: "waiting_input" },
  { value: "ended", label: "Ended", statuses: "exited,failed,stopped" },
  { value: "failed", label: "Failed", statuses: "failed" },
];

/** Free-text match over what a person would type: name, runner, cwd, ids, tenant. */
export function matchesQuery(s: SessionView, q: string | undefined): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return [s.name, s.runner, s.cwd, s.id, s.daemon_id, s.tenant, s.agent_session_id].some(
    (v) => typeof v === "string" && v.toLowerCase().includes(needle),
  );
}

/** All sessions across daemons, live (DESIGN 9.1 `/sessions?daemon=&status=&q=`). */
export function SessionsPage() {
  const { client, perms } = useApp();
  const search = useSearch({ from: "/sessions" });
  const tenant = useTenant();
  const navigate = useNavigate({ from: "/sessions" });
  const statuses = STATUS_FILTERS.find((f) => f.value === (search.status ?? ""))?.statuses;
  const sessions = useQuery(
    sessionsQuery(client, {
      ...(search.daemon ? { daemon_id: search.daemon } : {}),
      ...(statuses ? { status: statuses } : {}),
      ...(tenant ? { tenant } : {}),
    }),
  );
  const daemons = useQuery(daemonsQuery(client));
  const daemonById = useMemo(() => new Map((daemons.data ?? []).map((d) => [d.daemon_id, d])), [daemons.data]);
  const statusSet = statuses ? new Set(statuses.split(",")) : undefined;
  const rows = useMemo(
    () =>
      (sessions.data?.sessions ?? [])
        // Live pushes can add sessions outside the current filter: filter again here.
        .filter((s) => (!search.daemon || s.daemon_id === search.daemon) && (!statusSet || statusSet.has(s.status)))
        .filter((s) => !tenant || s.tenant === tenant)
        .filter((s) => matchesQuery(s, search.q))
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [sessions.data, search.daemon, search.q, statusSet, tenant],
  );
  const now = useNow(15_000);
  const filtered = Boolean(search.q || search.daemon || search.status);
  const set = (patch: Record<string, string | undefined>) =>
    void navigate({ search: (p) => ({ ...p, ...patch }), replace: true });

  return (
    <div>
      <PageHeader
        title="Sessions"
        meta={
          sessions.data ? (
            <span>
              {rows.length} shown{sessions.data.more ? ", more on the daemons" : ""}
            </span>
          ) : null
        }
        actions={
          perms.control && (
            <Button asChild size="sm">
              <Link
                to="/sessions/new"
                search={(p) => ({ tenant: (p as { tenant?: string }).tenant, daemon: search.daemon })}
              >
                <RiAddLine size={16} /> Start session
              </Link>
            </Button>
          )
        }
      />
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 md:px-6">
        <div className="relative min-w-[180px] flex-1 sm:max-w-[280px]">
          <RiSearchLine
            size={14}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
          />
          <input
            className="field h-8 pl-8"
            placeholder="Search name, cwd, id"
            // Keyed on the URL value, so Clear filters empties the field too.
            key={search.q ? "q" : "empty"}
            defaultValue={search.q ?? ""}
            onChange={(e) => set({ q: e.target.value || undefined })}
            aria-label="Search sessions"
          />
        </div>
        <select
          className="field h-8 w-auto pr-8"
          value={search.daemon ?? ""}
          onChange={(e) => set({ daemon: e.target.value || undefined })}
          aria-label="Daemon"
        >
          <option value="">All daemons</option>
          {(daemons.data ?? []).map((d) => (
            <option key={d.daemon_id} value={d.daemon_id}>
              {visibleText(d.name ?? d.daemon_id)}
            </option>
          ))}
        </select>
        <select
          className="field h-8 w-auto pr-8"
          value={search.status ?? ""}
          onChange={(e) => set({ status: e.target.value || undefined })}
          aria-label="Status"
        >
          {STATUS_FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      {sessions.isPending ? (
        <SkeletonRows />
      ) : sessions.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={sessions.error} retry={() => void sessions.refetch()} />
        </div>
      ) : rows.length === 0 ? (
        <Empty
          icon={<RiTerminalBoxLine size={18} />}
          title={daemons.data?.length ? "No sessions match" : "No daemons yet"}
          action={
            filtered && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => set({ q: undefined, daemon: undefined, status: undefined })}
              >
                Clear filters
              </Button>
            )
          }
        >
          {daemons.data?.length ? (
            "Sessions your daemons run show here live, across every machine."
          ) : (
            <>
              Pair a daemon to see its sessions.{" "}
              <Link to="/daemons" className="text-ink underline underline-offset-4">
                Daemons
              </Link>
            </>
          )}
        </Empty>
      ) : (
        <>
          <table className="vt hidden md:table" data-testid="sessions-table">
            <thead>
              <tr>
                <th className="pl-6">Session</th>
                <th>Status</th>
                <th>Daemon</th>
                <th>Runner</th>
                <th>Tenant</th>
                <th className="pr-6 text-right">Started</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <SessionRow key={`${s.daemon_id}/${s.id}`} s={s} daemon={daemonById.get(s.daemon_id)} now={now} />
              ))}
            </tbody>
          </table>
          <ul className="md:hidden">
            {rows.map((s) => (
              <li key={`${s.daemon_id}/${s.id}`} className="border-b border-border">
                <Link
                  to="/sessions/$daemonId/$sessionId"
                  params={{ daemonId: s.daemon_id, sessionId: s.id }}
                  className="block px-4 py-3"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-[14px] font-medium">
                      <Visible text={s.name ?? s.id} />
                    </span>
                    <span className="shrink-0 text-xs text-muted">{relativeTime(s.created_at, now)}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                    <SessionStatus session={s} className="text-xs" />
                    <Visible text={s.runner} className="font-mono" />
                    <span className="truncate">
                      <Visible text={daemonById.get(s.daemon_id)?.name ?? s.daemon_id} />
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function SessionRow({ s, daemon, now }: { s: SessionView; daemon: DaemonView | undefined; now: number }) {
  const navigate = useNavigate();
  const pending = s.pending_approvals_count ?? s.pending_approvals.length;
  const href = { to: "/sessions/$daemonId/$sessionId" as const, params: { daemonId: s.daemon_id, sessionId: s.id } };
  return (
    <tr data-link onClick={() => void navigate(href)}>
      <td className="max-w-[420px] pl-6">
        <Link {...href} className="block min-w-0" onClick={(e) => e.stopPropagation()}>
          <span className="block truncate font-medium">
            <Visible text={s.name ?? s.id} />
          </span>
          <span className="block truncate font-mono text-[11.5px] text-muted">
            <Visible text={s.cwd} />
          </span>
        </Link>
      </td>
      <td>
        <span className="flex items-center gap-2">
          <SessionStatus session={s} />
          {pending > 0 && <Pill tone="warn">{pending} pending</Pill>}
        </span>
      </td>
      <td className="max-w-[200px] truncate">
        <Visible text={daemon?.name ?? s.daemon_id} />
      </td>
      <td className="font-mono text-[12.5px]">
        <Visible text={s.runner} />
      </td>
      <td className="font-mono text-[12px] text-muted">{s.tenant ? <Visible text={s.tenant} /> : "none"}</td>
      <td className="pr-6 text-right text-muted">{relativeTime(s.created_at, now)}</td>
    </tr>
  );
}
