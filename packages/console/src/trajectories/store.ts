import fs from "node:fs";
import path from "node:path";

/**
 * Runs from trajectory stores (DESIGN 5.5). STAND-IN for core's `TrajectoryStore` reader (core request K1, not
 * landed): this interface follows K1's filed shape, and `jsonlTrajectories(dir)` reads a directory of
 * `*.trajectory.jsonl` segments (FOUNDATIONS 2.3: a header line without `events`, then one event per line). The
 * Postgres reader waits for K1. Field conventions until K1 to K3 land: a segment's run is
 * `attributes.trajectory_id` (else the header `id`), its episode `attributes.episode_id`, its tenant `tenant` or
 * `attributes.tenant`, and `suspend` / `resume` events (K3) mark waits.
 */
export interface Segment {
  file: string;
  id: string;
  episode_id: string | null;
  started_at: string | null;
  /** Where it ran: host, process, workflow and step ids, replay or recovery, from attributes. */
  attributes: Record<string, unknown>;
  event_count: number;
  error: { type: string; message: string } | null;
}

export type RunStatus = "completed" | "failed" | "suspended";

export interface RunSummary {
  trajectory_id: string;
  tenant: string | null;
  status: RunStatus;
  started_at: string | null;
  episodes: number;
  segments: number;
}

export interface SuspendGap {
  from: string;
  to: string | null;
  elapsed_ms: number | null;
  approval_id?: string;
  reason?: string;
}

export interface StitchedRun extends RunSummary {
  segments_detail: Segment[];
  /** Events of every segment, ordered by time, deduplicated by event `id`. */
  events: Record<string, unknown>[];
  suspends: SuspendGap[];
  /** Elapsed wall time vs time not spent suspended. */
  elapsed_ms: number | null;
  active_ms: number | null;
}

export interface TrajectoryStore {
  list(query: {
    scope: readonly string[] | null;
    status?: RunStatus;
    before?: string;
    limit?: number;
  }): Promise<RunSummary[]>;
  get(trajectoryId: string): Promise<StitchedRun | undefined>;
}

interface ParsedSegment {
  header: Record<string, unknown>;
  events: Record<string, unknown>[];
  file: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const time = (event: Record<string, unknown>): number => {
  const at = str(event.started_at) ?? str(event.at) ?? str(event.timestamp);
  return at ? Date.parse(at) : Number.NaN;
};

function readSegment(file: string): ParsedSegment | undefined {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  // A partial last line is ignored until it is complete (writers append whole lines).
  if (!text.endsWith("\n")) lines.pop();
  const parsed: Record<string, unknown>[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) parsed.push(value as Record<string, unknown>);
    } catch {
      // A malformed line is skipped; the rest of the segment still reads.
    }
  }
  const [header, ...events] = parsed;
  if (!header) return undefined;
  return { header, events, file };
}

const attrs = (header: Record<string, unknown>): Record<string, unknown> =>
  header.attributes && typeof header.attributes === "object" ? (header.attributes as Record<string, unknown>) : {};
const runIdOf = (h: Record<string, unknown>) => str(attrs(h).trajectory_id) ?? str(h.id) ?? "unknown";
const tenantOf = (h: Record<string, unknown>) => str(h.tenant) ?? str(attrs(h).tenant);

/** Stitch segments into one run: ordered by event time, deduplicated by event `id` (DESIGN 5.5). */
export function stitch(trajectoryId: string, segments: readonly ParsedSegment[]): StitchedRun {
  const ordered = [...segments].sort(
    (a, b) =>
      Date.parse(String(a.header.started_at ?? "")) - Date.parse(String(b.header.started_at ?? "")) ||
      a.file.localeCompare(b.file),
  );
  const seen = new Set<string>();
  const tagged: { event: Record<string, unknown>; order: number }[] = [];
  let order = 0;
  for (const segment of ordered) {
    for (const event of segment.events) {
      const id = str(event.id);
      if (id) {
        if (seen.has(id)) continue; // a re-executed step with a deterministic id appears once
        seen.add(id);
      }
      tagged.push({ event: { ...event, segment: path.basename(segment.file) }, order: order++ });
    }
  }
  tagged.sort((a, b) => {
    const ta = time(a.event);
    const tb = time(b.event);
    return Number.isNaN(ta) || Number.isNaN(tb) || ta === tb ? a.order - b.order : ta - tb;
  });
  const events = tagged.map((t) => t.event);
  const suspends: SuspendGap[] = [];
  let open: SuspendGap | undefined;
  for (const event of events) {
    if (event.type === "suspend") {
      open = {
        from: str(event.started_at) ?? str(event.at) ?? "",
        to: null,
        elapsed_ms: null,
        ...(str(event.approval_id) ? { approval_id: str(event.approval_id)! } : {}),
        ...(str(event.reason) ? { reason: str(event.reason)! } : {}),
      };
      suspends.push(open);
    } else if (event.type === "resume" && open) {
      open.to = str(event.started_at) ?? str(event.at);
      open.elapsed_ms = open.to ? Date.parse(open.to) - Date.parse(open.from) : null;
      open = undefined;
    }
  }
  const segmentsDetail: Segment[] = ordered.map((s) => ({
    file: path.basename(s.file),
    id: str(s.header.id) ?? "",
    episode_id: str(attrs(s.header).episode_id),
    started_at: str(s.header.started_at),
    attributes: attrs(s.header),
    event_count: s.events.length,
    error: (s.header.error as Segment["error"]) ?? null,
  }));
  const times = events.map(time).filter((t) => !Number.isNaN(t));
  const startedAt = segmentsDetail[0]?.started_at ?? null;
  const first = startedAt ? Date.parse(startedAt) : times[0];
  const last = times.length ? Math.max(...times) : undefined;
  const elapsed = first !== undefined && last !== undefined && !Number.isNaN(first) ? last - first : null;
  const suspended = suspends.reduce((n, g) => n + (g.elapsed_ms ?? 0), 0);
  const status: RunStatus = open ? "suspended" : segmentsDetail.at(-1)?.error ? "failed" : "completed";
  return {
    trajectory_id: trajectoryId,
    tenant: ordered.map((s) => tenantOf(s.header)).find((t) => t !== null) ?? null,
    status,
    started_at: startedAt,
    episodes: new Set(segmentsDetail.map((s) => s.episode_id ?? s.id)).size,
    segments: segmentsDetail.length,
    segments_detail: segmentsDetail,
    events,
    suspends,
    elapsed_ms: elapsed,
    active_ms: elapsed === null ? null : elapsed - suspended,
  };
}

/** A directory of `*.trajectory.jsonl` segments, read-only, confined to the directory by realpath. */
export function jsonlTrajectories(dir: string): TrajectoryStore {
  const root = fs.realpathSync(dir);
  const load = (): Map<string, ParsedSegment[]> => {
    const runs = new Map<string, ParsedSegment[]>();
    const walk = (current: string, depth: number) => {
      if (depth > 4) return;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(current, entry.name);
        let real: string;
        try {
          real = fs.realpathSync(full);
        } catch {
          continue;
        }
        const rel = path.relative(root, real);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue; // no symlink escape
        const stat = fs.statSync(real);
        if (stat.isDirectory()) walk(real, depth + 1);
        else if (stat.isFile() && entry.name.endsWith(".trajectory.jsonl")) {
          const segment = readSegment(real);
          if (!segment) continue;
          const id = runIdOf(segment.header);
          runs.set(id, [...(runs.get(id) ?? []), segment]);
        }
      }
    };
    walk(root, 0);
    return runs;
  };
  return {
    async list(query) {
      const runs = [...load()].map(([id, segments]) => stitch(id, segments));
      const visible = runs.filter(
        (r) =>
          (query.scope === null || (r.tenant !== null && query.scope.includes(r.tenant))) &&
          (query.status === undefined || r.status === query.status),
      );
      visible.sort(
        (a, b) =>
          (b.started_at ?? "").localeCompare(a.started_at ?? "") || b.trajectory_id.localeCompare(a.trajectory_id),
      );
      const start = query.before ? visible.findIndex((r) => r.trajectory_id === query.before) + 1 : 0;
      return visible
        .slice(start, start + Math.min(query.limit ?? 50, 500))
        .map(({ segments_detail: _s, events: _e, suspends: _g, elapsed_ms: _x, active_ms: _y, ...summary }) => summary);
    },
    async get(trajectoryId) {
      const segments = load().get(trajectoryId);
      return segments ? stitch(trajectoryId, segments) : undefined;
    },
  };
}
