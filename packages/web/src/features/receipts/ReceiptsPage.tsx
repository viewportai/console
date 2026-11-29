import {
  RiAnchorLine,
  RiArrowRightSLine,
  RiCheckboxCircleLine,
  RiDownload2Line,
  RiErrorWarningLine,
  RiReceiptLine,
} from "@remixicon/react";
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Receipt, SourceView, VerifyView } from "@viewportai/console/client";
import { useMemo, useRef, useState } from "react";
import { useTenant } from "../../app/tenant";
import {
  CopyButton,
  Empty,
  ErrorState,
  KV,
  KVList,
  Notice,
  PageHeader,
  Pill,
  SectionTitle,
  Segmented,
  Skeleton,
  SkeletonRows,
} from "../../components/kit";
import { JsonView, Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { download } from "../../lib/download";
import { canonicalJson } from "../../lib/json";
import { qk, sourcesQuery } from "../../lib/queries";
import { formatTime, relativeTime } from "../../lib/time";
import { visibleText } from "../../lib/visible";
import type { ReceiptSearch } from "../../router";
import { RECEIPT_RANGES } from "../../router";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { personLabel } from "../inbox/model";
import {
  chainOf,
  filterReceipts,
  flattenRows,
  groupInputs,
  hashedFields,
  lifecycles,
  resultOf,
  toJsonl,
  toolOf,
} from "./model";

const KINDS = [
  "decision",
  "approval_requested",
  "approval_response",
  "approval_decided",
  "executed",
  "checkpoint",
  "operator_action",
];

const receiptSources = (list: SourceView[] | undefined) =>
  (list ?? []).filter((s) => s.kind === "receipts" || s.kind === "hitl_store");

function useVerify(sourceId: string, tenant?: string) {
  const { client } = useApp();
  return useQuery({
    queryKey: qk.verify(sourceId, tenant),
    queryFn: () => client.sources.verify(sourceId, tenant ? { tenant } : {}),
    staleTime: 15_000,
  });
}

/** "Verified 1,204 entries, head sha256:c0ff..." or "Broken at seq 731: ...", exactly what was checked (8.1, 8.2). */
export function VerifyLine({ v, compact }: { v: VerifyView; compact?: boolean }) {
  // `count` and `head` at the top level describe the first chain; the total spans every visible chain.
  const total = v.chains.length > 0 ? v.chains.reduce((n, c) => n + c.count, 0) : v.count;
  const head = v.chains.length > 1 ? null : v.head;
  if (!v.ok)
    return (
      <span className="inline-flex items-center gap-1.5 text-danger-ink" data-verify="broken">
        <RiErrorWarningLine size={15} />
        {v.error ? (
          <>
            Broken at seq {v.error.seq}: <Visible text={v.error.reason} />
          </>
        ) : (
          "Broken"
        )}
      </span>
    );
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-success-ink" data-verify="ok">
      <RiCheckboxCircleLine size={15} className="shrink-0" />
      <span className="min-w-0 truncate">
        Verified {total.toLocaleString("en-US")} {total === 1 ? "entry" : "entries"}
        {!compact && v.chains.length > 1 && ` in ${v.chains.length} chains`}
        {head && !compact && (
          <>
            {" "}
            · head <span className="font-mono text-[12px]">{head.digest.slice(0, 15)}…</span>
          </>
        )}
        {v.anchor_checked && " · anchor checked"}
      </span>
    </span>
  );
}

/** Every chain: Console's own plus registered receipt files and HITL stores, each verified on read. */
export function ReceiptsPage() {
  const { client } = useApp();
  const tenant = useTenant();
  const sources = useQuery(sourcesQuery(client));
  const list = receiptSources(sources.data);
  const verifies = useQueries({
    queries: list.map((s) => ({
      queryKey: qk.verify(s.id, tenant),
      queryFn: () => client.sources.verify(s.id, tenant ? { tenant } : {}),
      staleTime: 15_000,
    })),
  });
  return (
    <div>
      <PageHeader
        title="Receipts"
        meta={
          <span>Hash-chained audit logs of every answer and control action, verified each time they are read.</span>
        }
      />
      {sources.isPending ? (
        <SkeletonRows rows={3} />
      ) : sources.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={sources.error} />
        </div>
      ) : (
        <ul className="divide-y divide-border" data-testid="chains">
          {list.map((s, i) => {
            const v = verifies[i];
            return (
              <li key={s.id}>
                <Link
                  to="/receipts/$sourceId"
                  params={{ sourceId: s.id }}
                  className="flex items-center gap-3 px-4 py-3.5 hover:bg-surface-2/50 md:px-6"
                >
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[5px] border border-border bg-bg text-muted">
                    <RiReceiptLine size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 font-medium">
                      <Visible text={s.name} />
                      {s.id === "console" ? (
                        <Pill tone="muted">this Console</Pill>
                      ) : (
                        <Pill tone="muted">{s.kind === "hitl_store" ? "HITL store" : "file"}</Pill>
                      )}
                    </span>
                    <span className="mt-0.5 block text-sm">
                      {v?.data ? (
                        <VerifyLine v={v.data} compact />
                      ) : v?.error ? (
                        <span className="text-danger-ink">
                          <Visible text={v.error instanceof Error ? v.error.message : "Could not verify"} />
                        </span>
                      ) : (
                        <span className="text-muted">Verifying</span>
                      )}
                    </span>
                  </span>
                  <RiArrowRightSLine size={16} className="text-faint" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function ReceiptsChainPage() {
  const { sourceId } = useParams({ from: "/receipts/$sourceId" });
  const search = useSearch({ from: "/receipts/$sourceId" });
  const navigate = useNavigate({ from: "/receipts/$sourceId" });
  const tenantFilter = useTenant();
  const { client, perms } = useApp();
  const queries = useQueryClient();
  const sources = useQuery(sourcesQuery(client));
  const source = receiptSources(sources.data).find((s) => s.id === sourceId);
  const chain = search.chain ?? tenantFilter;
  const verify = useVerify(sourceId, chain);
  // Pages of 500 with the server's `next` cursor; "Load more" asks for the following page.
  const pages = useInfiniteQuery({
    queryKey: qk.receipts(sourceId, { kind: search.kind, approval: search.approval, by: search.by, chain }),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.sources.receiptsPage(sourceId, {
        ...(search.kind ? { kind: search.kind } : {}),
        ...(search.approval ? { approval_id: search.approval } : {}),
        ...(search.by ? { by: search.by } : {}),
        ...(chain ? { tenant: chain } : {}),
        ...(pageParam ? { after: pageParam } : {}),
        limit: 500,
      }),
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const receipts = { ...pages, data: useMemo(() => pages.data?.pages.flatMap((p) => p.receipts), [pages.data]) };
  const filtered = useMemo(
    () =>
      filterReceipts(receipts.data ?? [], { tool: search.tool, status: search.status, range: search.range })
        .slice()
        .sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq),
    [receipts.data, search.tool, search.status, search.range],
  );
  const tools = useMemo(
    () => [...new Set((receipts.data ?? []).map(toolOf).filter(Boolean))].sort() as string[],
    [receipts.data],
  );
  const results = useMemo(
    () => [...new Set((receipts.data ?? []).map(resultOf).filter(Boolean))].sort(),
    [receipts.data],
  );
  const [anchorBusy, setAnchorBusy] = useState(false);
  const [anchor, setAnchor] = useState<{ seq: number; digest: string; at: string } | null>(null);
  const [exporting, setExporting] = useState(false);
  const set = (patch: Partial<ReceiptSearch>) => void navigate({ search: (p) => ({ ...p, ...patch }), replace: true });
  const group = search.group ?? "entries";

  const exportChain = async () => {
    setExporting(true);
    try {
      // A chain verifies only whole: export every entry of the selected chain, not the filtered view.
      const all: Receipt[] = [];
      let after = 0;
      for (let i = 0; i < 1000; i++) {
        const page = await client.sources.receipts(sourceId, {
          after_seq: after,
          limit: 1000,
          ...(chain ? { tenant: chain } : {}),
        });
        const mine = page.filter((r) => (chain ? chainOf(r) === chain : true));
        all.push(...mine);
        if (page.length < 1000) break;
        after = page.at(-1)!.seq;
      }
      download(
        `receipts-${sourceId}${chain ? `-${chain}` : ""}.jsonl`,
        toJsonl(all.sort((a, b) => a.seq - b.seq)),
        "application/x-ndjson",
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex h-[calc(100dvh-52px-56px-env(safe-area-inset-bottom))] min-h-0 flex-col md:h-[calc(100dvh-52px)]">
      <PageHeader
        crumbs={
          <>
            <Link to="/receipts" className="hover:text-ink">
              Receipts
            </Link>
            <span className="text-faint">/</span>
          </>
        }
        title={source ? <Visible text={source.name} /> : sourceId}
        meta={
          verify.data ? (
            <VerifyLine v={verify.data} />
          ) : verify.error ? (
            <span className="text-danger-ink">
              <Visible text={verify.error instanceof Error ? verify.error.message : "Could not verify"} />
            </span>
          ) : (
            <span>Verifying</span>
          )
        }
        actions={
          <>
            <Button variant="secondary" size="sm" loading={exporting} onClick={() => void exportChain()}>
              <RiDownload2Line size={15} /> Export
            </Button>
            {sourceId === "console" && perms.admin && (
              <Button
                variant="secondary"
                size="sm"
                loading={anchorBusy}
                onClick={async () => {
                  setAnchorBusy(true);
                  try {
                    setAnchor(await client.receipts.anchor());
                    await queries.invalidateQueries({ queryKey: ["verify", sourceId] });
                  } finally {
                    setAnchorBusy(false);
                  }
                }}
              >
                <RiAnchorLine size={15} /> Anchor
              </Button>
            )}
          </>
        }
      />
      {(anchor || verify.data?.command || (verify.data && verify.data.chains.length > 1)) && (
        <div className="space-y-2 border-b border-border px-4 py-3 md:px-6">
          {anchor && (
            <Notice tone="ok" icon={<RiAnchorLine size={16} />}>
              Head at seq {anchor.seq} is <span className="font-mono text-[12px]">{anchor.digest}</span>. Store it
              outside Console to detect a full rewrite later.
              <CopyButton value={anchor.digest} label="Copy anchor digest" className="ml-1 inline-flex align-middle" />
            </Notice>
          )}
          {verify.data?.command && (
            <p className="flex min-w-0 items-center gap-2 text-xs text-muted">
              Verify it yourself:
              <code className="min-w-0 truncate font-mono text-[12px] text-ink">{verify.data.command}</code>
              <CopyButton value={verify.data.command} label="Copy command" />
            </p>
          )}
          {verify.data && verify.data.chains.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="chain-list">
              <span className="mr-1 text-xs text-muted">Chains</span>
              <ChainChip
                active={!search.chain}
                onClick={() => set({ chain: undefined })}
                label="All"
                ok={verify.data.ok}
              />
              {verify.data.chains.map((c) => (
                <ChainChip
                  key={c.chain ?? "__default"}
                  active={search.chain === (c.chain ?? undefined) && !!search.chain}
                  onClick={() => set({ chain: c.chain ?? undefined })}
                  label={c.chain ?? "default"}
                  ok={c.ok}
                  count={c.count}
                />
              ))}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 md:px-6">
        <select
          className="field h-8 w-auto pr-8"
          value={search.kind ?? ""}
          onChange={(e) => set({ kind: e.target.value || undefined })}
          aria-label="Kind"
        >
          <option value="">Any kind</option>
          {KINDS.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <input
          className="field h-8 w-[180px] font-mono text-[12.5px]"
          placeholder="Approval id"
          defaultValue={search.approval ?? ""}
          onChange={(e) => set({ approval: e.target.value.trim() || undefined })}
          aria-label="Approval id"
        />
        <input
          className="field h-8 w-[160px] font-mono text-[12.5px]"
          placeholder="By"
          defaultValue={search.by ?? ""}
          onChange={(e) => set({ by: e.target.value.trim() || undefined })}
          aria-label="By"
        />
        <select
          className="field h-8 w-auto pr-8"
          value={search.tool ?? ""}
          onChange={(e) => set({ tool: e.target.value || undefined })}
          aria-label="Tool"
        >
          <option value="">Any tool</option>
          {tools.map((t) => (
            <option key={t} value={t}>
              {visibleText(t)}
            </option>
          ))}
        </select>
        <select
          className="field h-8 w-auto pr-8"
          value={search.status ?? ""}
          onChange={(e) => set({ status: e.target.value || undefined })}
          aria-label="Result"
        >
          <option value="">Any result</option>
          {results.map((t) => (
            <option key={t} value={t}>
              {visibleText(t)}
            </option>
          ))}
        </select>
        <select
          className="field h-8 w-auto pr-8"
          value={search.range ?? "all"}
          onChange={(e) =>
            set({ range: e.target.value === "all" ? undefined : (e.target.value as ReceiptSearch["range"]) })
          }
          aria-label="Time range"
        >
          {RECEIPT_RANGES.map((r) => (
            <option key={r} value={r}>
              {r === "all" ? "Any time" : `Last ${r}`}
            </option>
          ))}
        </select>
        <Segmented
          label="Group"
          className="ml-auto"
          value={group}
          onChange={(g) => set({ group: g === "entries" ? undefined : g })}
          options={[
            { value: "entries", label: "Entries" },
            { value: "lifecycle", label: "By approval" },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1">
        {receipts.isPending ? (
          <SkeletonRows />
        ) : receipts.error ? (
          <div className="p-4 md:p-6">
            <ErrorState error={receipts.error} retry={() => void receipts.refetch()} />
          </div>
        ) : filtered.length === 0 ? (
          <Empty icon={<RiReceiptLine size={18} />} title="No entries match" />
        ) : group === "lifecycle" ? (
          <LifecycleView list={filtered} sourceId={sourceId} />
        ) : (
          <EntryTable list={filtered} sourceId={sourceId} />
        )}
      </div>
      {pages.hasNextPage && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-4 py-2 text-xs text-muted md:px-6">
          <span>
            {(receipts.data ?? []).length.toLocaleString("en-US")} entries loaded; filters apply to what is loaded.
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={pages.isFetchingNextPage}
            onClick={() => void pages.fetchNextPage()}
            data-testid="receipts-more"
          >
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}

function ChainChip({
  active,
  onClick,
  label,
  ok,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  ok: boolean;
  count?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-[4px] border px-2 font-mono text-[12px]",
        active ? "border-ink bg-ink text-surface" : "border-border bg-surface text-ink hover:bg-surface-2",
      )}
    >
      <span className="dot !h-1.5 !w-1.5" data-tone={ok ? "ok" : "danger"} />
      <Visible text={label} />
      {count !== undefined && <span className={active ? "text-surface/70" : "text-muted"}>{count}</span>}
    </button>
  );
}

function EntryTable({ list, sourceId }: { list: Receipt[]; sourceId: string }) {
  const { me } = useApp();
  const parent = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const rows = useMemo(() => flattenRows(groupInputs(list), expanded), [list, expanded]);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: () => 40,
    overscan: 16,
  });
  const cols = "grid-cols-[64px_1fr_auto] md:grid-cols-[72px_150px_170px_150px_minmax(0,1fr)_minmax(0,1fr)_110px]";
  return (
    <div ref={parent} className="scrollbar-thin h-full overflow-auto" data-testid="receipts-table">
      <div
        className={cn(
          "sticky top-0 z-[1] hidden h-8 items-center gap-3 border-b border-border bg-surface px-6 text-xs font-medium text-muted md:grid",
          cols,
        )}
      >
        <span>seq</span>
        <span>at</span>
        <span>kind</span>
        <span>approval</span>
        <span>tool</span>
        <span>by</span>
        <span>result</span>
      </div>
      <div className="relative" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((v) => {
          const row = rows[v.index]!;
          if (row.kind === "inputs") {
            const open = expanded.has(row.key);
            const seqs = row.entries.map((e) => e.seq);
            return (
              <button
                type="button"
                key={row.key}
                aria-expanded={open}
                data-testid="input-run"
                className={cn(
                  "absolute left-0 top-0 grid h-10 w-full items-center gap-3 border-b border-border px-4 text-left text-[12.5px] hover:bg-surface-2/50 md:px-6",
                  cols,
                )}
                style={{ transform: `translateY(${v.start}px)` }}
                onClick={() =>
                  setExpanded((s) => {
                    const n = new Set(s);
                    if (n.has(row.key)) n.delete(row.key);
                    else n.add(row.key);
                    return n;
                  })
                }
              >
                <span className="font-mono tabular-nums text-muted">
                  {Math.min(...seqs)}–{Math.max(...seqs)}
                </span>
                <span className="hidden font-mono text-muted md:block">{formatTime(row.first_at)}</span>
                <span className="col-span-1 truncate md:col-span-3">
                  <span className="font-mono">session_input</span>{" "}
                  <span className="text-muted">
                    {row.entries.length} inputs · {row.bytes} bytes · {formatTime(row.first_at)}–
                    {formatTime(row.last_at)}
                  </span>
                </span>
                <span className="hidden truncate font-mono text-muted md:block" title={row.by}>
                  <Visible text={personLabel(row.by, me.by)} />
                </span>
                <span className="truncate text-right text-muted md:text-left">{open ? "Hide" : "Show all"}</span>
              </button>
            );
          }
          const r = row.receipt;
          const chain = chainOf(r);
          return (
            <button
              type="button"
              key={`${chain}:${r.seq}:${r.id}`}
              data-nested={row.nested ? "" : undefined}
              className={cn(
                "absolute left-0 top-0 grid h-10 w-full items-center gap-3 border-b border-border px-4 text-left text-[12.5px] hover:bg-surface-2/50 md:px-6",
                row.nested && "bg-surface-2/30 pl-8 md:pl-10",
                cols,
              )}
              style={{ transform: `translateY(${v.start}px)` }}
              onClick={() =>
                void navigate({
                  to: "/receipts/$sourceId/$seq",
                  params: { sourceId, seq: String(r.seq) },
                  search: (p) => ({ ...p, chain: chain ?? undefined }),
                })
              }
            >
              <span className="font-mono tabular-nums text-muted">{r.seq}</span>
              <span className="hidden font-mono text-muted md:block">{formatTime(r.at, { ms: true })}</span>
              <span className="truncate font-mono">
                <Visible text={r.kind} />
              </span>
              <span className="hidden truncate font-mono text-muted md:block" title={String(r.approval_id ?? "")}>
                {typeof r.approval_id === "string" ? <Visible text={r.approval_id} /> : ""}
              </span>
              <span className="hidden truncate font-mono md:block">
                {toolOf(r) ? <Visible text={toolOf(r)!} /> : ""}
              </span>
              <span className="hidden truncate font-mono text-muted md:block">
                {typeof r.by === "string" ? (
                  <span title={r.by}>
                    <Visible text={personLabel(r.by, me.by)} />
                  </span>
                ) : (
                  ""
                )}
              </span>
              <span className="truncate text-right md:text-left">
                <ResultLabel value={resultOf(r)} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ResultLabel({ value }: { value: string }) {
  const tone =
    value === "approve" || value === "approved" || value === "allow" || value === "ok"
      ? "text-success-ink"
      : value === "deny" || value === "denied" || value === "failed"
        ? "text-danger-ink"
        : value === "ask"
          ? "text-warning-ink"
          : "text-muted";
  return <span className={cn("font-mono", tone)}>{value ? <Visible text={value} /> : ""}</span>;
}

function LifecycleView({ list, sourceId }: { list: Receipt[]; sourceId: string }) {
  const { me } = useApp();
  const { groups, other } = useMemo(() => lifecycles(list), [list]);
  return (
    <div className="scrollbar-thin h-full space-y-3 overflow-y-auto bg-bg p-4 md:p-6" data-testid="lifecycles">
      {groups.map((g) => (
        <div key={g.approval_id} className="rounded-md border border-border bg-surface">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5">
            <span className="font-mono text-[12.5px]">
              <Visible text={g.approval_id} />
            </span>
            {g.tool && (
              <span className="font-mono text-[12.5px] text-muted">
                <Visible text={g.tool} />
              </span>
            )}
            <span className="ml-auto">
              {g.outcome ? <ResultLabel value={g.outcome} /> : <span className="text-xs text-muted">undecided</span>}
            </span>
          </div>
          <ol className="flex flex-wrap gap-x-1 gap-y-2 px-4 py-3">
            {g.entries.map((e, i) => (
              <li key={`${e.seq}:${e.id}`} className="flex items-center gap-1">
                {i > 0 && <RiArrowRightSLine size={14} className="text-faint" />}
                <Link
                  to="/receipts/$sourceId/$seq"
                  params={{ sourceId, seq: String(e.seq) }}
                  search={(p) => ({ ...p, chain: chainOf(e) ?? undefined })}
                  className="inline-flex flex-col rounded-[4px] border border-border px-2 py-1 hover:border-border-strong"
                >
                  <span className="font-mono text-[11.5px]">
                    <Visible text={e.kind} />
                  </span>
                  <span className="text-[11px] text-muted">
                    {resultOf(e) && <ResultLabel value={resultOf(e)} />}{" "}
                    {typeof e.by === "string" && <Visible text={personLabel(e.by, me.by)} />}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {other.length > 0 && (
        <p className="text-xs text-muted">
          {other.length} entries without an approval id (operator actions) are in the Entries view.
        </p>
      )}
    </div>
  );
}

/** One entry: canonical JSON exactly as hashed, its digest, the link to the previous entry, cross-links. */
export function ReceiptEntryPage() {
  const { sourceId, seq } = useParams({ from: "/receipts/$sourceId/$seq" });
  const { chain } = useSearch({ from: "/receipts/$sourceId/$seq" });
  const { client } = useApp();
  const n = Number(seq);
  const entry = useQuery({
    queryKey: ["receipt", sourceId, n, chain ?? null],
    queryFn: async () => {
      const list = await client.sources.receipts(sourceId, {
        after_seq: n - 1,
        limit: 50,
        ...(chain ? { tenant: chain } : {}),
      });
      return (
        list.find((r) => r.seq === n && (chain ? chainOf(r) === chain : chainOf(r) === null)) ??
        list.find((r) => r.seq === n) ??
        null
      );
    },
    enabled: Number.isInteger(n) && n > 0,
  });
  const r = entry.data;
  const canonical = r ? canonicalJson(hashedFields(r)) : "";
  return (
    <div>
      <PageHeader
        crumbs={
          <>
            <Link to="/receipts" className="hover:text-ink">
              Receipts
            </Link>
            <span className="text-faint">/</span>
            <Link
              to="/receipts/$sourceId"
              params={{ sourceId }}
              search={(p) => ({ ...p, chain })}
              className="hover:text-ink"
            >
              {sourceId}
            </Link>
            {chain && (
              <span className="font-mono text-[12px]">
                · chain <Visible text={chain} />
              </span>
            )}
          </>
        }
        title={<span className="font-mono">seq {seq}</span>}
        meta={
          r && (
            <span className="font-mono text-[12.5px]">
              <Visible text={r.kind} /> · {formatTime(r.at, { ms: true })} · {relativeTime(r.at)}
            </span>
          )
        }
      />
      {entry.isPending ? (
        <div className="space-y-3 p-6">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : entry.error ? (
        <div className="p-4 md:p-6">
          <ErrorState error={entry.error} />
        </div>
      ) : !r ? (
        <Empty icon={<RiReceiptLine size={18} />} title="No such entry" />
      ) : (
        <div className="grid gap-6 p-4 md:p-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-4">
            <KVList>
              <KV label="Entry digest">
                <span className="flex items-center gap-1 font-mono text-[12px]">
                  <span className="break-all">{r.entry_digest}</span>
                  <CopyButton value={r.entry_digest} label="Copy digest" />
                </span>
              </KV>
              <KV label="Previous">
                {r.prev_digest ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <Link
                      to="/receipts/$sourceId/$seq"
                      params={{ sourceId, seq: String(r.seq - 1) }}
                      search={(p) => ({ ...p, chain })}
                      className="font-mono text-[12px] underline underline-offset-4"
                    >
                      seq {r.seq - 1}
                    </Link>
                    <span className="break-all font-mono text-[12px] text-muted">{r.prev_digest}</span>
                  </span>
                ) : (
                  <span className="text-muted">None: the first entry of its chain</span>
                )}
              </KV>
              <KV label="Id">
                <span className="font-mono text-[12px]">
                  <Visible text={r.id} />
                </span>
              </KV>
              {typeof r.by === "string" && (
                <KV label="By">
                  <span className="font-mono text-[12px]">
                    <Visible text={r.by} />
                  </span>
                </KV>
              )}
              {typeof r.approval_id === "string" && (
                <KV label="Approval">
                  <Link
                    to="/receipts/$sourceId"
                    params={{ sourceId }}
                    search={(p) => ({ ...p, approval: r.approval_id as string, group: "lifecycle", chain })}
                    className="font-mono text-[12px] underline underline-offset-4"
                  >
                    <Visible text={r.approval_id} />
                  </Link>
                  <span className="ml-2 text-xs text-muted">its whole lifecycle</span>
                </KV>
              )}
              {typeof r.daemon_id === "string" && typeof r.session_id === "string" && (
                <KV label="Session">
                  <Link
                    to="/sessions/$daemonId/$sessionId"
                    params={{ daemonId: r.daemon_id, sessionId: r.session_id }}
                    className="font-mono text-[12px] underline underline-offset-4"
                  >
                    <Visible text={r.session_id} />
                  </Link>
                </KV>
              )}
            </KVList>
            <div>
              <SectionTitle>Fields</SectionTitle>
              <div className="rounded-md border border-border bg-bg/50 px-3.5 py-3">
                <JsonView value={r} />
              </div>
            </div>
          </div>
          <div className="min-w-0">
            <SectionTitle actions={<CopyButton value={canonical} label="Copy canonical JSON" />}>
              Canonical JSON, as hashed
            </SectionTitle>
            <pre
              className="json whitespace-pre-wrap break-all rounded-md border border-border bg-bg/50 px-3.5 py-3"
              data-testid="canonical"
            >
              <Visible text={canonical} />
            </pre>
            <p className="mt-2 text-xs leading-relaxed text-muted">
              <span className="font-mono">entry_digest = sha256(canonical_json + prev_digest)</span>. Raw args never
              appear in receipts, only their digests.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
