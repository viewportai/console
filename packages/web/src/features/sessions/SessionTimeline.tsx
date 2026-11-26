import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { CaseTimeline, type Trajectory } from "@viewportai/evals-viewer";
import { useEffect, useState } from "react";
import { ErrorState, Skeleton } from "../../components/kit";
import { useApp } from "../../lib/app";

/**
 * The session as a trajectory (DESIGN 5.3 Timeline), in the evals viewer's `CaseTimeline`, the same component that
 * renders eval attempts and stored runs. While the session is live the trajectory is re-read at most every 2 s.
 */
export function SessionTimeline({
  daemonId,
  sessionId,
  version,
  live,
}: {
  daemonId: string;
  sessionId: string;
  version: number;
  live: boolean;
}) {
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
  return (
    <div className="scrollbar-thin h-full overflow-y-auto bg-bg px-4 py-4 md:px-6" data-testid="timeline">
      <CaseTimeline trajectory={trajectory.data} live={live} />
    </div>
  );
}
