import type { Trajectory } from "@viewportai/core";
import { readTrajectory, type StoredTrajectory, type TrajectoryStore } from "@viewportai/core/store";

/**
 * Runs from trajectory stores (DESIGN 5.5), read through core's `TrajectoryStore` and `readTrajectory` (core K1 to
 * K3): the stitching (log order, dedupe by event id, `episode_id` on every event, `attributes.episodes` with
 * segments and recovery labels, `attributes.status`, suspend and resume paired by `wait_id`) is core's, pinned by
 * its conformance vectors, so Console renders exactly what the recorder wrote.
 */
export type RunStatus = StoredTrajectory["status"];

export interface RunSummary {
  trajectory_id: string;
  tenant: string | null;
  status: RunStatus;
  started_at: string;
  last_at: string;
  episodes: number;
}

export interface RunView extends RunSummary {
  /** The stitched `trajectory/v1`: every segment and episode, no duplicates. */
  trajectory: Trajectory;
}

export interface RunQuery {
  /** Tenant scope: `null` sees every tenant; a list only those tenants' runs (records without a tenant are hidden). */
  scope: readonly string[] | null;
  status?: RunStatus;
  /** Only runs that started before this one (a `trajectory_id` from an earlier page). */
  before?: string;
  limit?: number;
}

const toSummary = (t: StoredTrajectory): RunSummary => ({
  trajectory_id: t.trajectory_id,
  tenant: t.tenant ?? null,
  status: t.status,
  started_at: t.started_at,
  last_at: t.last_at,
  episodes: t.episode_count,
});

const newestFirst = (a: RunSummary, b: RunSummary) =>
  b.started_at.localeCompare(a.started_at) || b.trajectory_id.localeCompare(a.trajectory_id);

/** Console's tenant-scoped view over one store. */
export class RunSource {
  constructor(readonly store: TrajectoryStore) {}

  async #all(scope: readonly string[] | null): Promise<RunSummary[]> {
    const lists =
      scope === null
        ? [await this.store.list({})]
        : await Promise.all(scope.map(async (tenant) => this.store.list({ tenant })));
    return lists
      .flat()
      .map(toSummary)
      .filter((r) => scope === null || (r.tenant !== null && scope.includes(r.tenant)));
  }

  async list(query: RunQuery): Promise<RunSummary[]> {
    const runs = (await this.#all(query.scope))
      .filter((r) => query.status === undefined || r.status === query.status)
      .sort(newestFirst);
    const start = query.before ? runs.findIndex((r) => r.trajectory_id === query.before) + 1 : 0;
    return runs.slice(start, start + Math.min(Math.max(query.limit ?? 50, 1), 500));
  }

  /** One run, stitched. A trajectory id may exist under several tenants: `tenant` picks one, else the first visible. */
  async get(trajectoryId: string, scope: readonly string[] | null, tenant?: string): Promise<RunView | undefined> {
    const match = (await this.#all(scope)).find(
      (r) => r.trajectory_id === trajectoryId && (tenant === undefined || r.tenant === tenant),
    );
    if (!match) return undefined;
    const trajectory = await readTrajectory(
      this.store,
      trajectoryId,
      match.tenant === null ? {} : { tenant: match.tenant },
    );
    return { ...match, trajectory };
  }
}
