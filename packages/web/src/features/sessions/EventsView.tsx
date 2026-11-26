import { useVirtualizer } from "@tanstack/react-virtual";
import { useMemo, useRef, useState } from "react";
import { Pill } from "../../components/kit";
import { JsonView, Visible } from "../../components/text";
import { formatTime } from "../../lib/time";
import { cn } from "../../ui/cn";
import { type EventRecordLike, truncationsOf } from "./model";

/** One line describing an event, for the raw log. */
export function eventSummary(e: Record<string, unknown> & { type: string }): string {
  switch (e.type) {
    case "output":
      return typeof e.data === "string" ? e.data.replace(/\s+/g, " ").slice(0, 160) : `${String(e.stream)} bytes`;
    case "message":
      return `${String(e.role)}${e.partial ? " (partial)" : ""}: ${String(e.content).slice(0, 140)}`;
    case "tool_call":
      return `${String(e.tool_name)} ${String(e.status)}`;
    case "status":
      return `${String(e.previous ?? "start")} → ${String(e.status)}`;
    case "approval_requested":
      return `${String((e.action as { tool_name?: string })?.tool_name ?? "")} ${String(e.approval_id)}`;
    case "approval_resolved":
      return `${String(e.decision)} by ${String(e.resolved_by)}`;
    case "model_call": {
      const u = e.usage as { input_tokens?: number; output_tokens?: number } | undefined;
      return `${String(e.model ?? "")} ${u?.input_tokens ?? 0} in / ${u?.output_tokens ?? 0} out`;
    }
    case "exit":
      return `code ${String(e.exit_code)}${e.signal ? ` signal ${String(e.signal)}` : ""}`;
    case "error":
      return String((e.error as { message?: string })?.message ?? "");
    default:
      return "";
  }
}

/** The raw event log (DESIGN 5.3 Events): seq, time, type, JSON. Virtualized: sessions can hold many events. */
export function EventsView({ records }: { records: readonly EventRecordLike[] }) {
  const [type, setType] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const types = useMemo(() => [...new Set(records.map((r) => r.event.type))].sort(), [records]);
  const rows = useMemo(() => (type ? records.filter((r) => r.event.type === type) : records), [records, type]);
  const parent = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: () => 34,
    overscan: 12,
  });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2 md:px-6">
        <select
          className="field h-8 w-auto pr-8"
          value={type}
          onChange={(e) => setType(e.target.value)}
          aria-label="Event type"
        >
          <option value="">All types</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <span className="text-xs text-muted">{rows.length} events</span>
      </div>
      <div ref={parent} className="scrollbar-thin min-h-0 flex-1 overflow-auto" data-testid="events">
        <div className="relative w-full" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map((v) => {
            const r = rows[v.index]!;
            const expanded = open === r.seq;
            const cut = truncationsOf(r.event).length > 0;
            return (
              <div
                key={r.seq}
                ref={virtual.measureElement}
                data-index={v.index}
                className="absolute left-0 top-0 w-full border-b border-border"
                style={{ transform: `translateY(${v.start}px)` }}
              >
                <button
                  type="button"
                  onClick={() => setOpen(expanded ? null : r.seq)}
                  className={cn(
                    "grid w-full grid-cols-[56px_96px_1fr] items-center gap-3 px-4 py-2 text-left text-[12.5px] hover:bg-surface-2/50 md:grid-cols-[64px_110px_150px_1fr] md:px-6",
                    expanded && "bg-surface-2/60",
                  )}
                  aria-expanded={expanded}
                >
                  <span className="font-mono text-muted tabular-nums">{r.seq}</span>
                  <span className="hidden font-mono text-muted md:block">{formatTime(r.at, { ms: true })}</span>
                  <span className="flex items-center gap-1.5 font-mono">
                    <Visible text={r.event.type} />
                    {cut && <Pill tone="warn">truncated</Pill>}
                  </span>
                  <span className="col-span-3 truncate font-mono text-muted md:col-span-1">
                    <Visible text={eventSummary(r.event)} />
                  </span>
                </button>
                {expanded && (
                  <div className="border-t border-border bg-bg/60 px-4 py-3 md:px-6">
                    <JsonView value={r} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
