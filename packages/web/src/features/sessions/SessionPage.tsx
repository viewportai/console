import { RiDownload2Line, RiPauseLine, RiPlayLine, RiStopLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { DaemonView, SessionView } from "@viewportai/console/client";
import { lazy, Suspense, useMemo, useState } from "react";
import { Dialog, ErrorState, Notice, PageHeader, Skeleton, Tab, TabList, Tabs } from "../../components/kit";
import { isLiveSession, SessionStatus } from "../../components/status";
import { Visible } from "../../components/text";
import { canControlDaemon, useApp } from "../../lib/app";
import { download } from "../../lib/download";
import { useLive } from "../../lib/live";
import { daemonsQuery, qk, sessionQuery } from "../../lib/queries";
import { importWithReload } from "../../lib/stale-build";
import { relativeTime } from "../../lib/time";
import { middleTruncate } from "../../lib/visible";
import type { SessionViewName } from "../../router";
import { Button } from "../../ui/button";
import { Conversation } from "./Conversation";
import { EventsView } from "./EventsView";
import { foldConversation, formatCost, formatTokens, isPtySession, usageTotals } from "./model";
import { SessionTimeline } from "./SessionTimeline";
import { useSessionStream } from "./stream";

const Terminal = lazy(importWithReload(() => import("./Terminal")));

/**
 * One session (DESIGN 5.3, 5.4): Conversation, Terminal, Timeline and Events over one event stream; start, input,
 * interrupt and stop for controllers on a daemon that paired Console as a controller; Continue for a session that a
 * daemon restart interrupted.
 */
export default function SessionPage() {
  const { daemonId, sessionId } = useParams({ from: "/sessions/$daemonId/$sessionId" });
  const search = useSearch({ from: "/sessions/$daemonId/$sessionId" });
  const navigate = useNavigate({ from: "/sessions/$daemonId/$sessionId" });
  const { client, perms } = useApp();
  const live = useLive();
  const detail = useQuery(sessionQuery(client, daemonId, sessionId));
  const daemons = useQuery(daemonsQuery(client));
  const daemon = daemons.data?.find((d) => d.daemon_id === daemonId);
  const stream = useSessionStream(client, live, daemonId, sessionId);
  const records = stream.records;
  const rows = useMemo(() => foldConversation(records), [records]);
  const totals = useMemo(() => usageTotals(rows), [rows]);

  const session = detail.data?.session;
  const runner = daemon?.runners.find((r) => r.name === session?.runner);
  const hasOutput = stream.outputs.length > 0;
  const ptySession = isPtySession({
    session,
    outputStreams: stream.outputs.map((r) => String(r.event.stream)),
  });
  const inputSession =
    runner?.capabilities.structured_events === false ||
    (!runner && hasOutput && !stream.records.some((r) => r.event.type === "message"));
  const hasStructured = rows.some((r) => r.kind === "message" || r.kind === "tool" || r.kind === "approval");
  // The runner's capabilities pick the default view (DESIGN 5.3); a session that wrote only output opens on Terminal.
  const defaultView: SessionViewName =
    runner?.capabilities.structured_events === false || (!stream.loading && hasOutput && !hasStructured)
      ? "terminal"
      : "conversation";
  const view = search.view ?? defaultView;
  const control = canControlDaemon(perms, daemon?.role) && daemon?.connection.status === "online";

  if (detail.error)
    return (
      <div className="p-4 md:p-6">
        <ErrorState error={detail.error} retry={() => void detail.refetch()} />
      </div>
    );
  if (!session)
    return (
      <div className="space-y-3 p-6">
        <Skeleton className="h-5 w-64" />
        <Skeleton className="h-4 w-96" />
        <Skeleton className="mt-6 h-40 w-full" />
      </div>
    );

  const title = session.name ?? session.id;
  return (
    <div className="flex h-[calc(100dvh-52px-56px-env(safe-area-inset-bottom))] min-h-0 flex-col md:h-[calc(100dvh-52px)]">
      <PageHeader
        crumbs={
          <>
            <Link to="/sessions" className="hover:text-ink">
              Sessions
            </Link>
            <span className="text-faint">/</span>
            <Link
              to="/sessions"
              search={(p) => ({ ...p, daemon: daemonId })}
              className="min-w-0 truncate hover:text-ink"
            >
              <Visible text={daemon?.name ?? daemonId} />
            </Link>
          </>
        }
        title={<Visible text={title} />}
        meta={
          <>
            <SessionStatus session={session} />
            <Visible text={session.runner} className="font-mono text-[12.5px]" />
            <span
              className="min-w-0 max-w-[420px] font-mono text-[12.5px]"
              title={session.cwd}
              data-testid="session-cwd"
            >
              <Visible text={middleTruncate(session.cwd, 56)} />
            </span>
            {session.tenant && (
              <span className="font-mono text-[12.5px]">
                tenant <Visible text={session.tenant} />
              </span>
            )}
            <span>{relativeTime(session.created_at)}</span>
            {totals.input + totals.output > 0 && (
              <span className="font-mono text-[12.5px]">
                {formatTokens(totals.input)} in / {formatTokens(totals.output)} out
                {totals.cost !== null && ` · ${formatCost(totals.cost)}`}
              </span>
            )}
          </>
        }
        actions={<SessionActions session={session} daemon={daemon} control={control} />}
      />
      {session.attributes_truncated && (
        <div className="border-b border-border px-4 py-2 text-xs text-warning-ink md:px-6">
          The daemon dropped this session's attributes to fit its size limit.
        </div>
      )}
      {session.error && (
        <div className="border-b border-border px-4 py-2.5 md:px-6">
          <Notice tone={session.error.code === "daemon.interrupted_by_restart" ? "warn" : "danger"}>
            <span className="font-mono text-[12px]">{session.error.code}</span> <Visible text={session.error.message} />
            {session.error.code === "daemon.interrupted_by_restart" &&
              " The outcome is unknown; Console never re-runs it by itself."}
          </Notice>
        </div>
      )}
      <Tabs
        value={view}
        onValueChange={(v) => void navigate({ search: (p) => ({ ...p, view: v as SessionViewName }), replace: true })}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex items-center justify-between gap-3 px-4 md:px-6">
          <TabList className="flex-1 border-b-0">
            <Tab value="conversation">Conversation</Tab>
            <Tab value="terminal">
              Terminal
              {hasOutput && isLiveSession(session.status) && (
                // Only while the session runs: it is writing output there.
                <span
                  className="dot !h-1.5 !w-1.5"
                  data-tone="muted"
                  data-pulse
                  role="img"
                  aria-label="live output"
                  title="Live output"
                />
              )}
            </Tab>
            <Tab value="timeline">Timeline</Tab>
            <Tab value="events">
              Events <span className="font-mono text-[11px] text-faint">{records.length}</span>
            </Tab>
          </TabList>
          <ExportButton daemonId={daemonId} sessionId={sessionId} />
        </div>
        <div className="min-h-0 flex-1 border-t border-border">
          {stream.compacted > 0 && (
            <div className="border-b border-border bg-surface-2/40 px-4 py-1.5 text-xs text-muted md:px-6">
              Earlier output was compacted by the daemon ({stream.compacted} events).
            </div>
          )}
          {stream.error ? (
            <div className="p-4 md:p-6">
              <ErrorState error={stream.error} retry={() => void stream.start()} />
            </div>
          ) : view === "conversation" ? (
            <Conversation
              rows={rows}
              loading={stream.loading}
              session={session}
              daemonId={daemonId}
              control={control}
              lineEnding={inputSession ? (ptySession ? "\r" : "\n") : undefined}
              onTerminal={() => void navigate({ search: (p) => ({ ...p, view: "terminal" }), replace: true })}
            />
          ) : view === "terminal" ? (
            <Suspense fallback={<div className="p-6 text-sm text-muted">Loading terminal</div>}>
              <Terminal
                outputs={stream.outputs}
                outputRewinds={stream.outputRewinds}
                pty={ptySession}
                version={stream.version}
                daemonId={daemonId}
                sessionId={sessionId}
                interactive={control && isLiveSession(session.status)}
              />
            </Suspense>
          ) : view === "timeline" ? (
            <SessionTimeline
              daemonId={daemonId}
              sessionId={sessionId}
              version={stream.version}
              live={isLiveSession(session.status)}
              startedAt={session.created_at}
              onView={(v) => void navigate({ search: (p) => ({ ...p, view: v }), replace: true })}
            />
          ) : (
            <EventsView records={records} />
          )}
        </div>
      </Tabs>
    </div>
  );
}

function SessionActions({
  session,
  daemon,
  control,
}: {
  session: SessionView;
  daemon: DaemonView | undefined;
  control: boolean;
}) {
  const { client } = useApp();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const runner = daemon?.runners.find((r) => r.name === session.runner);
  const liveNow = isLiveSession(session.status);
  const canContinue =
    control &&
    session.error?.code === "daemon.interrupted_by_restart" &&
    runner?.capabilities.resume === true &&
    typeof session.agent_session_id === "string";

  const run = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
      await queries.invalidateQueries({ queryKey: qk.session(session.daemon_id, session.id) });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {control && liveNow && (
        <>
          <Button
            variant="secondary"
            size="sm"
            loading={busy === "interrupt"}
            onClick={() => void run("interrupt", () => client.sessions.interrupt(session.daemon_id, session.id))}
          >
            <RiPauseLine size={15} /> Interrupt
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setConfirmStop(true)}>
            <RiStopLine size={15} /> Stop
          </Button>
        </>
      )}
      {canContinue && (
        <Button
          size="sm"
          loading={busy === "continue"}
          onClick={() =>
            void run("continue", async () => {
              // Derived from the old session id: a retried click cannot fork the conversation twice (DESIGN 5.4).
              const next = await client.sessions.start(session.daemon_id, {
                runner: session.runner,
                cwd: session.cwd,
                resume: session.agent_session_id!,
                idempotency_key: `continue:${session.id}`,
                ...(session.name ? { name: session.name } : {}),
                ...(session.tenant ? { tenant: session.tenant } : {}),
              });
              await navigate({
                to: "/sessions/$daemonId/$sessionId",
                params: { daemonId: session.daemon_id, sessionId: next.id },
              });
            })
          }
        >
          <RiPlayLine size={15} /> Continue
        </Button>
      )}
      {error ? (
        <span className="max-w-[280px] truncate text-xs text-danger-ink" role="alert">
          <ErrorText error={error} />
        </span>
      ) : null}
      <Dialog
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        title="Stop this session?"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmStop(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={busy === "stop"}
              onClick={() =>
                void run("stop", () => client.sessions.stop(session.daemon_id, session.id)).then(() =>
                  setConfirmStop(false),
                )
              }
            >
              Stop session
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">
          The daemon ends the agent process. The stop is recorded in Console's receipts.
        </p>
      </Dialog>
    </>
  );
}

function ErrorText({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : String(error);
  return <Visible text={message} />;
}

/** "Export trajectory" downloads `trajectory/v1` JSON, ready to become an eval case fixture (DESIGN 5.3). */
function ExportButton({ daemonId, sessionId }: { daemonId: string; sessionId: string }) {
  const { client } = useApp();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      loading={busy}
      className="hidden sm:inline-flex"
      onClick={async () => {
        setBusy(true);
        try {
          const trajectory = await client.sessions.trajectory(daemonId, sessionId);
          download(`${sessionId}.trajectory.json`, JSON.stringify(trajectory, null, 2), "application/json");
        } finally {
          setBusy(false);
        }
      }}
    >
      <RiDownload2Line size={15} /> Export trajectory
    </Button>
  );
}
