import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { CaseTimeline, type Trajectory } from "@viewportai/evals-viewer";
import { useEffect, useState } from "react";
import { ErrorState, Skeleton } from "../../components/kit";
import { useApp } from "../../lib/app";
import { useNow } from "../../lib/hooks";
import { formatDuration } from "../../lib/time";

/**
 * The session as a trajectory (DESIGN 5.3 Timeline), in the evals viewer's `CaseTimeline`, the same component that
 * renders eval attempts and stored runs. While the session is live the trajectory is re-read at most every 2 s.
 */
export function SessionTimeline({
  daemonId,
  sessionId,
  version,
  live,
  startedAt,
  onView,
}: {
  daemonId: string;
  sessionId: string;
  version: number;
  live: boolean;
  /** When the session started, for "running for" while it is live. */
  startedAt?: string;
  /** Switch the session page to another tab. */
  onView?: (view: "terminal" | "events") => void;
}) {
  const now = useNow(1000);
  const { client } = useApp();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setTick(version), live ? 2000 : 0);
    return () => clearTimeout(t);
  }, [version, live]);
  const trajectory = useQuery({
    queryKey: ["trajectory", daemonId, sessionId, tick],
    queryFn: () => client.sessions.trajectory(daemonId, sessionId) as Promise<unknown> as Promise<Trajectory>,
    placeholderData: keepPreviousData,
  });
  if (trajectory.error)
    return (
      <div className="p-4 md:p-6">
        <ErrorState error={trajectory.error} />
      </div>
    );
  if (!trajectory.data)
    return (
      <div className="space-y-2 p-6">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  const running =
    live && startedAt ? (
      <p className="mb-3 text-xs text-muted" data-testid="timeline-running">
        Running for {formatDuration(Math.max(0, now - Date.parse(startedAt)))}
      </p>
    ) : null;
  // A command writes output, not structured events: say where its record is instead of an empty timeline.
  if (!hasStructuredEvents(trajectory.data))
    return (
      <div className="h-full bg-bg px-4 py-6 md:px-6" data-testid="timeline">
        {running}
        <p className="text-sm text-muted" data-testid="timeline-empty">
          This session has no structured events; see{" "}
          <button
            type="button"
            className="font-medium text-ink underline underline-offset-4"
            onClick={() => onView?.("terminal")}
          >
            Terminal
          </button>{" "}
          and{" "}
          <button
            type="button"
            className="font-medium text-ink underline underline-offset-4"
            onClick={() => onView?.("events")}
          >
            Events
          </button>
          .
        </p>
      </div>
    );
  return (
    <div className="scrollbar-thin h-full overflow-y-auto bg-bg px-4 py-4 md:px-6" data-testid="timeline">
      {running}
      <CaseTimeline trajectory={trajectory.data} live={live} />
    </div>
  );
}

/** Whether a trajectory has anything a timeline shows (model, tool, message, approval events), not only status. */
export function hasStructuredEvents(trajectory: Pick<Trajectory, "events">): boolean {
  return trajectory.events.some(
    (e) => !["status", "output", "session_status"].includes(String((e as { type?: unknown }).type)),
  );
}
