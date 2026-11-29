import {
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiChat3Line,
  RiCheckLine,
  RiCloseLine,
  RiCpuLine,
  RiErrorWarningLine,
  RiLoader4Line,
  RiSendPlaneLine,
  RiShieldCheckLine,
  RiToolsLine,
  RiUser3Line,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { SessionView } from "@viewportai/console/client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ErrorState, Pill, Skeleton, TruncatedChip } from "../../components/kit";
import { isLiveSession } from "../../components/status";
import { AgentText, JsonView, Visible } from "../../components/text";
import { useApp } from "../../lib/app";
import { inboxQuery } from "../../lib/queries";
import { formatDuration, formatTime } from "../../lib/time";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { personLabel } from "../inbox/model";
import { type ConversationRow, formatCost, formatTokens, hasConversation, truncationFor } from "./model";

/** The structured view of a session (DESIGN 5.3 Conversation), styled after the landing's run illustration. */
export function Conversation({
  rows,
  loading,
  session,
  daemonId,
  control,
  lineEnding,
  onTerminal,
}: {
  rows: ConversationRow[];
  loading: boolean;
  session: SessionView;
  daemonId: string;
  control: boolean;
  /** A command session: input is a line for the program (`\n` on a pipe, `\r` on a pty). Agents take text. */
  lineEnding?: "\n" | "\r";
  /** Switch the session page to its Terminal tab. */
  onTerminal?: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  // Follow new rows while the reader is at the bottom; stop following once they scroll up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rows` is the trigger
  useEffect(() => {
    if (follow) end.current?.scrollIntoView({ block: "end" });
  }, [rows, follow]);
  const canInput = control && isLiveSession(session.status);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={scroller}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
        }}
        data-testid="conversation"
      >
        <ol className="mx-auto max-w-[920px] px-4 py-4 md:px-6">
          {loading && rows.length === 0 ? (
            <li className="space-y-3">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/3" />
            </li>
          ) : lineEnding && !hasConversation(rows) ? (
            <>
              {/* A command session's lifecycle rows (started, exited) stay; the rest is in the terminal. */}
              {rows.map((row) => (
                <Row key={row.key} row={row} daemonId={daemonId} />
              ))}
              <li className="py-10 text-center text-sm text-muted" data-testid="conversation-command">
                Command sessions have no conversation. See{" "}
                <button
                  type="button"
                  className="font-medium text-ink underline underline-offset-4"
                  onClick={() => onTerminal?.()}
                >
                  Terminal
                </button>{" "}
                for output.
              </li>
            </>
          ) : rows.length === 0 ? (
            <li className="py-10 text-center text-sm text-muted">
              No structured events yet.{" "}
              {isLiveSession(session.status)
                ? "They appear here as the agent works."
                : "This runner may only write terminal output."}
            </li>
          ) : (
            rows.map((row) => <Row key={row.key} row={row} daemonId={daemonId} />)
          )}
          <div ref={end} />
        </ol>
      </div>
      {canInput && (
        <InputBar
          daemonId={daemonId}
          sessionId={session.id}
          waiting={session.status === "waiting_input"}
          lineEnding={lineEnding}
        />
      )}
    </div>
  );
}

function Step({
  icon,
  title,
  detail,
  right,
  tone,
  children,
  expandable,
  testId,
}: {
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  right?: ReactNode;
  tone?: "warn" | "danger" | "ok";
  children?: ReactNode;
  expandable?: boolean;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const main = (
    <>
      <span
        className={cn(
          "grid h-7 w-7 shrink-0 place-items-center rounded-[5px] border border-border bg-bg text-muted",
          tone === "warn" && "border-warning-line bg-warning-soft text-warning-ink",
          tone === "danger" && "border-danger-line bg-danger-soft text-danger-ink",
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium">{title}</span>
        {detail && <span className="mt-0.5 block truncate font-mono text-[11.5px] text-muted">{detail}</span>}
      </span>
    </>
  );
  // The right-hand slot sits outside the toggle button, so links in it stay real links.
  const side = right && <span className="flex shrink-0 items-center gap-2 text-xs text-muted">{right}</span>;
  return (
    <li className="-mx-2.5 my-0.5" data-testid={testId}>
      {expandable ? (
        <div
          className={cn(
            "flex items-center gap-3 rounded-md border border-transparent pr-2.5 transition-colors hover:bg-bg",
            open && "border-border bg-bg",
          )}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-2.5 text-left"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
          >
            {main}
            <span className="shrink-0 text-faint" aria-hidden="true">
              {open ? <RiArrowDownSLine size={16} /> : <RiArrowRightSLine size={16} />}
            </span>
          </button>
          {side}
        </div>
      ) : (
        <div className="flex items-center gap-3 px-2.5 py-2">
          {main}
          {side}
        </div>
      )}
      {expandable && open && <div className="ml-[52px] mr-2.5 mt-1 space-y-3 pb-2">{children}</div>}
    </li>
  );
}

function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-[11px] font-medium text-muted">{label}</p>
      <div className="rounded-md border border-border bg-surface px-3 py-2">{children}</div>
    </div>
  );
}

const summarize = (v: unknown, max = 160): string => {
  const s = typeof v === "string" ? v : (JSON.stringify(v) ?? "");
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function Row({ row, daemonId }: { row: ConversationRow; daemonId: string }) {
  switch (row.kind) {
    case "message": {
      const cut = truncationFor(row.truncations, "content");
      const user = row.role === "user";
      return (
        <li className="my-3 grid grid-cols-[28px_1fr] gap-3" data-testid="message" data-role={row.role}>
          <span
            className={cn(
              "grid h-7 w-7 place-items-center rounded-[5px] border",
              user ? "border-border-strong bg-surface-2 text-ink" : "border-border bg-bg text-muted",
            )}
          >
            {user ? <RiUser3Line size={14} /> : <RiChat3Line size={14} />}
          </span>
          <div className="min-w-0 pt-[3px]">
            <p className="mb-1 flex items-center gap-2 text-[11.5px] text-muted">
              <span className="font-medium text-ink/80">{row.role}</span>
              <span>{formatTime(row.at)}</span>
              {row.streaming && (
                <span className="inline-flex items-center gap-1">
                  <RiLoader4Line size={11} className="animate-spin motion-reduce:animate-none" /> writing
                </span>
              )}
            </p>
            {user || row.role === "system" ? (
              <p className="whitespace-pre-wrap text-[14px] leading-relaxed [overflow-wrap:anywhere]">
                <Visible text={row.content} newlines tabs />
              </p>
            ) : (
              <AgentText text={row.content} />
            )}
            {cut && (
              <TruncatedChip
                path={cut.path}
                digest={cut.digest}
                kept={`${[...row.content].length} chars`}
                className="mt-2"
              />
            )}
          </div>
        </li>
      );
    }
    case "tool": {
      const dur = row.ended_at ? Date.parse(row.ended_at) - Date.parse(row.at) : null;
      const argsCut = truncationFor(row.truncations, "args");
      const resultCut = truncationFor(row.truncations, "result");
      return (
        <Step
          testId="tool-call"
          icon={<RiToolsLine size={14} />}
          tone={row.status === "failed" ? "danger" : undefined}
          title={
            <>
              <span className="truncate font-mono">
                <Visible text={row.tool_name} />
              </span>
              {(argsCut || resultCut) && <Pill tone="warn">truncated</Pill>}
            </>
          }
          detail={<Visible text={summarize(row.args)} />}
          right={
            <>
              {dur !== null && <span className="font-mono">{formatDuration(dur)}</span>}
              {row.status === "started" ? (
                <RiLoader4Line
                  size={15}
                  className="animate-spin text-info-ink motion-reduce:animate-none"
                  aria-label="running"
                />
              ) : row.status === "failed" ? (
                <RiCloseLine size={15} className="text-danger-ink" aria-label="failed" />
              ) : (
                <RiCheckLine size={15} className="text-success-ink" aria-label="completed" />
              )}
            </>
          }
          expandable
        >
          <Labeled label="Args">
            {argsCut && <TruncatedChip path={argsCut.path} digest={argsCut.digest} className="mb-2" />}
            <JsonView value={row.args} />
          </Labeled>
          {row.result !== undefined && (
            <Labeled label="Result">
              {resultCut && <TruncatedChip path={resultCut.path} digest={resultCut.digest} className="mb-2" />}
              {typeof row.result === "string" ? (
                <pre className="json whitespace-pre-wrap [overflow-wrap:anywhere]">
                  <Visible text={row.result} newlines tabs />
                </pre>
              ) : (
                <JsonView value={row.result} />
              )}
            </Labeled>
          )}
          {row.error && (
            <Labeled label="Error">
              <p className="text-sm text-danger-ink">
                <span className="font-mono text-[12px]">{row.error.type}</span>{" "}
                <Visible text={row.error.message} newlines />
              </p>
            </Labeled>
          )}
          <p className="font-mono text-[11px] text-faint">
            call <Visible text={row.call_id} />
          </p>
        </Step>
      );
    }
    case "approval": {
      const d = row.decision;
      const approved = d?.decision === "allow";
      return (
        <Step
          testId="approval"
          icon={<RiShieldCheckLine size={14} />}
          tone={d ? (approved ? undefined : "danger") : "warn"}
          title={
            <>
              <span className="text-muted">approval</span>
              <span className="truncate font-mono">
                <Visible text={row.tool_name} />
              </span>
            </>
          }
          detail={
            d ? (
              <>
                <DecidedBy daemonId={daemonId} approvalId={row.approval_id} decision={d} approved={approved} />
                {d.actor && (
                  <>
                    {" "}
                    (claims <Visible text={d.actor} />)
                  </>
                )}
              </>
            ) : row.args_truncated ? (
              "args too large for the event; open it in the Inbox"
            ) : (
              <Visible text={summarize(row.args)} />
            )
          }
          right={
            d ? (
              <Pill tone={approved ? "ok" : "danger"}>{approved ? "approved" : "denied"}</Pill>
            ) : (
              <>
                <Pill tone="warn">waiting</Pill>
                <OpenInInbox daemonId={daemonId} approvalId={row.approval_id} />
              </>
            )
          }
          expandable
        >
          {row.reason && (
            <p className="border-l-2 border-border-strong pl-3 text-sm">
              <span className="text-muted">Agent says: </span>
              <Visible text={row.reason} newlines />
            </p>
          )}
          <Labeled label="Args">
            {row.args_truncated ? (
              <p className="text-sm text-muted">
                The daemon left the args out of this event because they are large. The Inbox fetches and verifies them
                in full.
              </p>
            ) : (
              <JsonView value={row.args} />
            )}
          </Labeled>
          <p className="font-mono text-[11px] text-faint">{row.approval_id}</p>
        </Step>
      );
    }
    case "model":
      return (
        <Step
          icon={<RiCpuLine size={14} />}
          title={
            <>
              <span className="text-muted">model</span>
              <span className="truncate font-mono">{row.model ?? "call"}</span>
            </>
          }
          detail={`${formatTokens(row.usage.input_tokens)} in / ${formatTokens(row.usage.output_tokens)} out${
            row.usage.cache_read_tokens ? ` · ${formatTokens(row.usage.cache_read_tokens)} cached` : ""
          }`}
          right={
            typeof row.usage.cost_usd === "number" ? (
              <span className="font-mono">{formatCost(row.usage.cost_usd)}</span>
            ) : undefined
          }
        />
      );
    case "status":
      return (
        <li className="my-2 flex items-center gap-3 text-xs text-muted">
          <span className="h-px flex-1 bg-border" />
          {row.status.replace("_", " ")} · {formatTime(row.at)}
          <span className="h-px flex-1 bg-border" />
        </li>
      );
    case "exit":
      return (
        <li className="my-2 flex items-center gap-3 text-xs text-muted">
          <span className="h-px flex-1 bg-border" />
          exited {row.exit_code !== null ? `with code ${row.exit_code}` : row.signal ? `on ${row.signal}` : ""} ·{" "}
          {formatTime(row.at)}
          <span className="h-px flex-1 bg-border" />
        </li>
      );
    case "error":
      return (
        <li className="my-2">
          <div className="flex items-start gap-2.5 rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-sm text-danger-ink">
            <RiErrorWarningLine size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono text-[12px]">
                <Visible text={row.code} />
              </span>{" "}
              <Visible text={row.message} newlines />
            </span>
          </div>
        </li>
      );
    default:
      return (
        <Step
          icon={<RiToolsLine size={14} />}
          title={
            <span className="font-mono text-muted">
              <Visible text={row.type} />
            </span>
          }
          expandable
        >
          <JsonView value={row.event} />
        </Step>
      );
  }
}

/** Send text to the agent (`session.input { text }`). One request id per send, so a retry is deduped. */
function InputBar({
  daemonId,
  sessionId,
  waiting,
  lineEnding,
}: {
  daemonId: string;
  sessionId: string;
  waiting: boolean;
  lineEnding?: "\n" | "\r";
}) {
  const { client } = useApp();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      // A command reads lines: end the input like Enter would, or the program never sees it.
      await client.sessions.input(daemonId, sessionId, { text: lineEnding ? `${text}${lineEnding}` : text }, requestId);
      setText("");
      setRequestId(crypto.randomUUID());
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="shrink-0 border-t border-border bg-surface px-4 py-3 md:px-6">
      <form
        className="mx-auto flex max-w-[920px] items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          className="field min-h-[40px] flex-1 resize-none"
          rows={1}
          placeholder={lineEnding ? "Send input" : waiting ? "The agent is waiting for you" : "Message the agent"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setRequestId(crypto.randomUUID());
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          aria-label={lineEnding ? "Send input" : "Message the agent"}
        />
        <Button type="submit" size="md" loading={busy} disabled={!text.trim()} aria-label="Send">
          <RiSendPlaneLine size={15} /> <span className="hidden sm:inline">Send</span>
        </Button>
      </form>
      {error ? <ErrorState error={error} className="mx-auto mt-2 max-w-[920px]" /> : null}
    </div>
  );
}

/**
 * Who decided an approval and why, in the Inbox's words ("Approved by you: reason"): the inbox item's person and
 * reason when Console has it, else the daemon's `resolved_by` (a peer id reads as this Console).
 */
function DecidedBy({
  daemonId,
  approvalId,
  decision,
  approved,
}: {
  daemonId: string;
  approvalId: string;
  decision: { resolved_by: string; reason?: string };
  approved: boolean;
}) {
  const { client, me } = useApp();
  const queries = useQueryClient();
  const inbox = useQuery(inboxQuery(client, queries));
  const item = inbox.data?.find((i) => i.approval_id === approvalId && i.source.id === daemonId);
  const who = item?.decision?.person ?? item?.decision?.by ?? decision.resolved_by;
  const reason = item?.decision?.reason ?? decision.reason;
  return (
    <span data-testid="decided-by">
      {approved ? "Approved" : "Denied"} by <Visible text={personLabel(who, me.by)} />
      {reason ? (
        <>
          : <Visible text={reason} />
        </>
      ) : null}
    </span>
  );
}

/** The inbox item for a waiting approval, found by approval id in the live inbox. */
function OpenInInbox({ daemonId, approvalId }: { daemonId: string; approvalId: string }) {
  const { client } = useApp();
  const queries = useQueryClient();
  const inbox = useQuery(inboxQuery(client, queries));
  const item = inbox.data?.find((i) => i.approval_id === approvalId && i.source.id === daemonId);
  return item ? (
    <Link
      to="/inbox/$key"
      params={{ key: item.key }}
      className="font-medium text-ink underline-offset-4 hover:underline"
    >
      Open in Inbox
    </Link>
  ) : (
    <Link to="/inbox" className="font-medium text-ink underline-offset-4 hover:underline">
      Inbox
    </Link>
  );
}
