import { RiCheckDoubleLine, RiInboxLine, RiShieldCheckLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { DaemonView, InboxItem } from "@viewportai/console/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTenant } from "../../app/tenant";
import { Empty, ErrorState, Kbd, Pill, Segmented, SkeletonRows } from "../../components/kit";
import { Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { isTyping, useNow } from "../../lib/hooks";
import { daemonsQuery, type InboxMeta, inboxQuery, loadMoreInbox, qk } from "../../lib/queries";
import { formatCountdown, relativeTime, remainingMs, urgency } from "../../lib/time";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { InboxDetail } from "./InboxDetail";
import { filterInbox, flatOrder, groupInbox, type InboxGroup, step } from "./model";

/**
 * The inbox (DESIGN 6.4): make the right decision fast and safely. Grouped by source, sorted by expiry, countdowns
 * corrected for skew; `j`/`k` move, `a`/`d` choose, `Enter` confirms, `e` edits. At phone width the list and the
 * item are separate screens, with Deny and Approve pinned to the bottom.
 */
export function InboxPage() {
  const { client } = useApp();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { key?: string };
  const search = useSearch({ strict: false }) as { view?: "pending" | "recent"; source?: string };
  const tenant = useTenant();
  const view = search.view ?? "pending";
  const inbox = useQuery(inboxQuery(client, queries));
  const meta = useQuery<InboxMeta>({
    queryKey: qk.inboxMeta,
    queryFn: () => ({ counts: {}, clock_skew_ms: {} }),
    enabled: false,
  });
  const daemons = useQuery(daemonsQuery(client));
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);

  const visible = useMemo(
    () => filterInbox(inbox.data ?? [], { tenant, source: search.source, view }),
    [inbox.data, tenant, search.source, view],
  );
  const counts = useMemo(() => {
    const base = (inbox.data ?? []).filter((i) => tenant === undefined || i.tenant === tenant);
    return {
      pending: base.filter((i) => i.status === "pending").length,
      recent: base.filter((i) => i.status !== "pending").length,
    };
  }, [inbox.data, tenant]);
  const groups = useMemo(() => groupInbox(visible, { expanded, recent: view === "recent" }), [visible, expanded, view]);
  const order = useMemo(() => flatOrder(groups), [groups]);
  const selected = params.key ? (inbox.data ?? []).find((i) => i.key === params.key) : undefined;

  const open = useCallback(
    (key: string | undefined, replace = false) => {
      const keep = { view: search.view, source: search.source };
      if (key) void navigate({ to: "/inbox/$key", params: { key }, search: keep, replace });
      else void navigate({ to: "/inbox", search: keep, replace });
    },
    [navigate, search.view, search.source],
  );

  // j / k move through the visible order; the detail handles a, d, e, Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        const next = step(order, params.key, e.key === "j" ? 1 : -1);
        if (next) {
          open(next, true);
          requestAnimationFrame(() =>
            listRef.current?.querySelector(`[data-key="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" }),
          );
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [order, params.key, open]);

  const daemonById = useMemo(() => new Map((daemons.data ?? []).map((d) => [d.daemon_id, d])), [daemons.data]);
  const skewOf = (item: InboxItem) =>
    item.source.kind === "daemon"
      ? (meta.data?.clock_skew_ms[item.source.id] ?? daemonById.get(item.source.id)?.clock_skew_ms ?? 0)
      : 0;

  return (
    <div className="flex h-[calc(100dvh-52px-56px-env(safe-area-inset-bottom))] min-h-0 md:h-[calc(100dvh-52px)]">
      {/* List */}
      <section
        aria-label="Approvals"
        className={cn(
          "flex min-h-0 w-full flex-col border-r border-border md:w-[380px] md:shrink-0 lg:w-[420px]",
          params.key && "hidden md:flex",
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <h1 className="text-[15px] font-medium">Inbox</h1>
          <Segmented
            as="tab"
            label="Inbox view"
            value={view}
            onChange={(v) =>
              void navigate({ to: "/inbox", search: { source: search.source, view: v === "pending" ? undefined : v } })
            }
            options={[
              { value: "pending", label: "Pending", count: counts.pending },
              { value: "recent", label: "Recent", count: counts.recent },
            ]}
          />
        </div>
        {search.source && (
          <div className="flex items-center justify-between border-b border-border bg-surface-2/40 px-4 py-1.5 text-xs text-muted">
            <span>
              Filtered to one source <span className="font-mono">{search.source}</span>
            </span>
            <Link
              to="/inbox"
              search={{ view: search.view }}
              className="font-medium text-ink underline underline-offset-4"
            >
              Show all
            </Link>
          </div>
        )}
        <div ref={listRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto" data-testid="inbox-list">
          {inbox.isPending ? (
            <SkeletonRows />
          ) : inbox.error ? (
            <div className="p-4">
              <ErrorState error={inbox.error} retry={() => void inbox.refetch()} />
            </div>
          ) : groups.length === 0 ? (
            view === "pending" ? (
              <Empty icon={<RiCheckDoubleLine size={18} />} title="Nothing waiting">
                When an agent asks to run a tool, or a HITL gate asks a person, it lands here.
              </Empty>
            ) : (
              <>
                <Empty icon={<RiInboxLine size={18} />} title="No recent answers">
                  Approvals decided in the last 90 days show here.
                </Empty>
                {meta.data?.next && <LoadMore />}
              </>
            )
          ) : (
            <>
              {groups.map((g) => (
                <Group
                  key={g.source.id}
                  group={g}
                  daemon={g.source.kind === "daemon" ? daemonById.get(g.source.id) : undefined}
                  selectedKey={params.key}
                  onOpen={(key) => open(key)}
                  skewOf={skewOf}
                  onExpand={() => setExpanded((s) => new Set(s).add(g.source.id))}
                  recent={view === "recent"}
                />
              ))}
              {view === "recent" && meta.data?.next && <LoadMore />}
            </>
          )}
        </div>
        <div className="hidden items-center gap-3 border-t border-border px-4 py-2 text-[11.5px] text-muted md:flex">
          <span className="inline-flex items-center gap-1">
            <Kbd>j</Kbd>
            <Kbd>k</Kbd> move
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>a</Kbd> approve
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>d</Kbd> deny
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>e</Kbd> edit
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>↵</Kbd> confirm
          </span>
        </div>
      </section>

      {/* Detail */}
      <section aria-label="Approval" className={cn("min-h-0 min-w-0 flex-1", !params.key && "hidden md:block")}>
        {params.key ? (
          <InboxDetail key={params.key} itemKey={params.key} listed={selected} order={order} onOpen={open} />
        ) : counts.pending > 0 ? (
          <Empty
            icon={<RiShieldCheckLine size={18} />}
            title={`${counts.pending} waiting for an answer`}
            className="h-full"
          >
            Open one, or press <Kbd>j</Kbd> to start at the top. Every answer leaves a receipt.
          </Empty>
        ) : (
          // The list already says there is nothing waiting: the detail pane stays quiet instead of saying it twice.
          <div className="h-full" data-testid="inbox-detail-empty" />
        )}
      </section>
    </div>
  );
}

/** Older decided items beyond the first page (the inbox pages with `next`). */
function LoadMore() {
  const { client } = useApp();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="p-3">
      <Button
        variant="secondary"
        size="sm"
        className="w-full"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await loadMoreInbox(client, queries);
          } catch (e) {
            setError(e);
          } finally {
            setBusy(false);
          }
        }}
        data-testid="inbox-more"
      >
        Load older answers
      </Button>
      {error ? <ErrorState error={error} className="mt-2" /> : null}
    </div>
  );
}

function Group({
  group,
  daemon,
  selectedKey,
  onOpen,
  skewOf,
  onExpand,
  recent,
}: {
  group: InboxGroup;
  daemon: DaemonView | undefined;
  selectedKey: string | undefined;
  onOpen: (key: string) => void;
  skewOf: (item: InboxItem) => number;
  onExpand: () => void;
  recent: boolean;
}) {
  const online = group.source.kind !== "daemon" || daemon?.connection.status === "online";
  return (
    <div data-source={group.source.id}>
      <div className="sticky top-0 z-[1] flex items-center gap-2 border-b border-border bg-bg/95 px-4 py-1.5 backdrop-blur">
        <span className="dot !h-1.5 !w-1.5" data-tone={online ? "ok" : "off"} aria-hidden="true" />
        <span className="min-w-0 truncate text-[12.5px] font-medium">
          <Visible text={group.source.name} />
        </span>
        {group.source.kind === "daemon" && (
          <span className="truncate font-mono text-[11px] text-faint" title={group.source.id}>
            {group.source.id.slice(0, 8)}…
          </span>
        )}
        <span className="ml-auto shrink-0 font-mono text-[11px] text-muted">{group.total}</span>
      </div>
      <ul>
        {group.items.map((item) => (
          <Row
            key={item.key}
            item={item}
            selected={item.key === selectedKey}
            onOpen={onOpen}
            skewMs={skewOf(item)}
            recent={recent}
          />
        ))}
      </ul>
      {group.hidden > 0 && (
        <button
          type="button"
          onClick={onExpand}
          className="w-full border-b border-border px-4 py-2 text-left text-xs font-medium text-muted hover:bg-surface-2/50 hover:text-ink"
        >
          Show {group.hidden} more from <Visible text={group.source.name} />
        </button>
      )}
    </div>
  );
}

/** One line of the args, for the list: the most telling string value, else the JSON. */
export function argsSummary(args: unknown): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const entries = Object.entries(args as Record<string, unknown>);
    const preferred = ["command", "cmd", "path", "file_path", "url", "query"];
    for (const k of preferred) {
      const v = (args as Record<string, unknown>)[k];
      if (typeof v === "string" || typeof v === "number") return String(v);
    }
    if (entries.length === 0) return "{}";
    return entries
      .slice(0, 3)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(", ");
  }
  return JSON.stringify(args) ?? "";
}

function Row({
  item,
  selected,
  onOpen,
  skewMs,
  recent,
}: {
  item: InboxItem;
  selected: boolean;
  onOpen: (key: string) => void;
  skewMs: number;
  recent: boolean;
}) {
  const { serverOffsetMs } = useApp();
  const now = useNow(1000);
  const ms = remainingMs(item.expires_at, { now, serverOffsetMs, skewMs });
  const u = urgency(ms);
  const loading = item.blocked?.code === "loading";
  return (
    <li>
      <button
        type="button"
        data-key={item.key}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpen(item.key)}
        className={cn(
          "relative flex w-full flex-col gap-1 border-b border-border px-4 py-2.5 text-left transition-colors hover:bg-surface-2/50",
          selected && "bg-surface-2/80 hover:bg-surface-2/80",
        )}
      >
        {selected && <span className="absolute inset-y-0 left-0 w-[2px] bg-ink" aria-hidden="true" />}
        <span className="flex items-center gap-2">
          <span
            className="dot"
            data-tone={
              recent ? (item.status === "approved" ? "ok" : item.status === "denied" ? "danger" : "off") : "warn"
            }
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium">
            <Visible text={item.action.tool_name} />
          </span>
          {item.progress && item.progress.required > 1 && (
            <span className="shrink-0 font-mono text-[11px] text-muted">
              {item.progress.approvals} of {item.progress.required}
            </span>
          )}
          {recent ? (
            <span className="shrink-0 text-[11.5px] text-muted">{item.status}</span>
          ) : (
            <span
              className={cn(
                "shrink-0 font-mono text-[12px] tabular-nums",
                u === "urgent" || u === "expired"
                  ? "text-danger-ink"
                  : u === "soon"
                    ? "text-warning-ink"
                    : "text-muted",
              )}
              data-testid="countdown"
            >
              {ms > 0 ? `Expires in ${formatCountdown(ms)}` : formatCountdown(ms)}
            </span>
          )}
        </span>
        <span className="flex items-center gap-2 pl-[15px]">
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
            {loading ? (
              <span className="italic">Loading full action</span>
            ) : (
              <Visible text={argsSummary(item.action.args)} />
            )}
          </span>
          {item.delivery?.state === "failed" && <Pill tone="danger">not delivered</Pill>}
          {item.delivery?.state === "sending" && <Pill tone="info">sending</Pill>}
          {item.tenant && (
            <span className="shrink-0 font-mono text-[11px] text-faint">
              <Visible text={item.tenant} />
            </span>
          )}
          {recent && item.decision && (
            <span className="shrink-0 text-[11px] text-faint">{relativeTime(item.decision.at)}</span>
          )}
        </span>
      </button>
    </li>
  );
}
