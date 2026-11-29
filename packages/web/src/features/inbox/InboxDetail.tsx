import {
  RiArrowLeftLine,
  RiCheckLine,
  RiCloseLine,
  RiEditLine,
  RiErrorWarningLine,
  RiExternalLinkLine,
  RiLoader4Line,
  RiRobot2Line,
  RiShieldLine,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type AnswerResult, ConsoleApiError, type InboxItem } from "@viewportai/console/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { CopyButton, Dialog, ErrorState, Kbd, Notice, Pill, Skeleton } from "../../components/kit";
import { JsonView, Visible } from "../../components/text";
import { describeError, useApp } from "../../lib/app";
import { groupFingerprint } from "../../lib/fingerprint";
import { isInteractive, isTyping, useNow } from "../../lib/hooks";
import { diffLines, parseJson, pretty } from "../../lib/json";
import { daemonsQuery, type InboxMeta, qk } from "../../lib/queries";
import { formatCountdown, formatTime, relativeTime, remainingMs, urgency } from "../../lib/time";
import { hasBidi } from "../../lib/visible";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { type ConversationRow, foldConversation } from "../sessions/model";
import {
  allowedAnswers,
  answerBlock,
  approveReady,
  hiddenAcknowledgement,
  hiddenNotice,
  hiddenOf,
  newestCopy,
  nextAfter,
  personLabel,
  restrictionNote,
  upsertItem,
} from "./model";

type Armed = "approve" | "deny" | null;
type Outcome = { result: AnswerResult } | { error: unknown };

const APPROVE_AND_NEXT = "viewport.console.approve-and-next";

export function InboxDetail({
  itemKey,
  listed,
  order,
  onOpen,
}: {
  itemKey: string;
  listed: InboxItem | undefined;
  order: readonly InboxItem[];
  onOpen: (key: string | undefined, replace?: boolean) => void;
}) {
  const { client, perms, serverOffsetMs, me } = useApp();
  const queries = useQueryClient();
  // The item as the server has it now (the list may hold an older copy); live updates refresh the list copy.
  const fetched = useQuery({
    queryKey: qk.inboxItem(itemKey),
    queryFn: async () => {
      const { approve: _a, deny: _d, ...item } = await client.inbox.get(itemKey);
      return item as InboxItem;
    },
  });
  // The list's copy and the direct fetch can disagree (live pushes, a refetch after a digest mismatch).
  const listedAt = queries.getQueryState(qk.inbox)?.dataUpdatedAt ?? 0;
  const item = newestCopy(listed, fetched.data, listedAt, fetched.dataUpdatedAt);
  // The item's own source decides online state and skew: an item outside the loaded list still has a daemon.
  const daemons = useQuery(daemonsQuery(client));
  const meta = queries.getQueryData<InboxMeta>(qk.inboxMeta);
  const daemon = item?.source.kind === "daemon" ? daemons.data?.find((d) => d.daemon_id === item.source.id) : undefined;
  const skewMs =
    item?.source.kind === "daemon" ? (meta?.clock_skew_ms[item.source.id] ?? daemon?.clock_skew_ms ?? 0) : 0;
  const now = useNow(1000);
  const [armed, setArmed] = useState<Armed>(null);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [editing, setEditing] = useState(false);
  const [andNext, setAndNext] = useState(() => readFlag(APPROVE_AND_NEXT, true));
  // Hidden values: Approve needs the approver's explicit acknowledgement (every path: button, keyboard, edit).
  const [ackHidden, setAckHidden] = useState(false);
  const [hiddenRefusal, setHiddenRefusal] = useState<unknown>(undefined);
  const ackRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  // Arming an answer moves focus to its button, so Enter (on the button, or anywhere) does what the screen says.
  const approveRef = useRef<HTMLButtonElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const ms = item ? remainingMs(item.expires_at, { now, serverOffsetMs, skewMs }) : Number.NaN;
  const sourceName = item?.source.name ?? "";
  const block = item
    ? answerBlock(item, {
        canApprove: perms.approve,
        // Unknown until the daemons load: never call a daemon offline that Console has not reported on.
        sourceOnline: item.source.kind !== "daemon" || !daemons.data || daemon?.connection.status === "online",
        sourceName,
        // `expires_at` is on the daemon's clock: shown in this browser's time.
        expiresLabel: formatTime(new Date(Date.parse(item.expires_at) - skewMs - serverOffsetMs).toISOString()),
      })
    : undefined;
  const expired = item?.status === "pending" && ms <= 0;
  const answerable = !!item && !block && !expired && !busy;
  const allowed = item ? allowedAnswers(item) : [];
  const mayApprove = allowed.includes("approve");
  const hidden = hiddenOf(item, hiddenRefusal);
  const ready = approveReady(hidden, ackHidden);
  const mayDeny = allowed.includes("deny");

  const send = async (answer: "approve" | "deny", editedArgs?: unknown) => {
    if (!item || !answerable || !allowed.includes(answer)) return;
    if (answer === "approve" && !ready) {
      ackRef.current?.focus();
      return;
    }
    setBusy(true);
    setOutcome(null);
    const orderBefore = [...order];
    try {
      const bound = client.inbox.bind(item);
      const result =
        answer === "approve"
          ? await bound.approve({
              ...(reason.trim() ? { reason: reason.trim() } : {}),
              ...(editedArgs !== undefined ? { editedArgs } : {}),
              ...(hidden.count > 0 && ackHidden ? { acknowledgeHidden: true } : {}),
            })
          : await bound.deny({
              ...(reason.trim() ? { reason: reason.trim() } : {}),
              ...(message.trim() ? { message: message.trim() } : {}),
            });
      queries.setQueryData<InboxItem[]>(qk.inbox, (old) => upsertItem(old ?? [], result.item));
      queries.setQueryData(qk.inboxItem(item.key), result.item);
      setArmed(null);
      setEditing(false);
      const settled = result.outcome === "decided" || result.outcome === "accepted" || result.outcome === "sending";
      if (settled && andNext) {
        const pending = new Set(
          (queries.getQueryData<InboxItem[]>(qk.inbox) ?? [])
            .filter((i) => i.status === "pending" && i.key !== item.key)
            .map((i) => i.key),
        );
        const next = nextAfter(orderBefore, item.key, pending);
        if (next) {
          onOpen(next, true);
          return;
        }
      }
      setOutcome({ result });
    } catch (error) {
      setOutcome({ error });
      if (
        error instanceof ConsoleApiError &&
        error.code === "console.not_answerable" &&
        error.details?.blocked === "hidden_unacknowledged"
      ) {
        // The server knows of hidden values this copy did not show: show them and ask again.
        setHiddenRefusal(error);
        setAckHidden(false);
      }
      if (error instanceof ConsoleApiError && error.code === "console.digest_mismatch") {
        // A stale tab: reload the item so the person reviews what is current before answering again.
        const fresh = await fetched.refetch();
        if (fresh.data) queries.setQueryData<InboxItem[]>(qk.inbox, (old) => upsertItem(old ?? [], fresh.data!));
      }
    } finally {
      setBusy(false);
    }
  };

  // a / d arm, Enter confirms, e edits, Escape disarms (DESIGN 6.4).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || editing) return;
      if (e.key === "Escape") {
        if (armed) {
          // Disarming also takes focus off the armed button, so a following Enter sends nothing.
          setArmed(null);
          rootRef.current?.focus();
        } else if (!isTyping(e.target)) onOpen(undefined);
        return;
      }
      if (isTyping(e.target)) return;
      if (!answerable) return;
      if (e.key === "a" && mayApprove && !ready) {
        // Nothing to arm until the hidden values are acknowledged: take the approver to that box.
        e.preventDefault();
        ackRef.current?.focus();
      } else if (e.key === "a" && mayApprove) {
        e.preventDefault();
        setArmed("approve");
        approveRef.current?.focus();
      } else if (e.key === "d" && mayDeny) {
        e.preventDefault();
        setArmed("deny");
        denyRef.current?.focus();
      } else if (e.key === "e" && item?.can_edit && mayApprove) {
        e.preventDefault();
        setEditing(true);
      } else if (e.key === "Enter" && armed) {
        // Enter on a focused control belongs to that control (a focused Deny denies); it confirms the armed answer
        // only when focus is not on anything interactive.
        if (isInteractive(e.target)) {
          // An answer button that disagrees with the armed answer sends nothing (a guard; focus follows arming).
          const answer = (e.target as HTMLElement).closest<HTMLElement>("[data-answer]")?.dataset.answer;
          if (answer && answer !== armed) e.preventDefault();
          setArmed(null);
          return;
        }
        e.preventDefault();
        void send(armed);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!item)
    return fetched.error ? (
      <div className="p-6">
        <ErrorState error={fetched.error} />
      </div>
    ) : (
      <div className="space-y-3 p-6">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );

  const loading = item.blocked?.code === "loading";
  const argsText = JSON.stringify(item.action.args) ?? "";
  const u = urgency(ms);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focus target for the answer flow, not a form fieldset
    <div
      ref={rootRef}
      role="group"
      aria-label="Approval"
      tabIndex={-1}
      className="flex h-full min-h-0 flex-col outline-none"
      data-testid="inbox-detail"
      data-item={item.key}
      // Focus anywhere but the armed button (Edit, the other answer, a field) disarms: the hint never names an
      // answer that Enter on the focused control would not send.
      onFocus={(e) => {
        const answer = (e.target as HTMLElement).closest<HTMLElement>("[data-answer]")?.dataset.answer;
        // Functional: arming queues the answer and then focuses its button in the same event.
        if (e.target !== rootRef.current) setArmed((current) => (answer === current ? current : null));
      }}
    >
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        {/* Header */}
        <div className="border-b border-border px-4 py-3 md:px-6 md:py-4">
          <div className="mb-2 flex items-center gap-2 md:hidden">
            <button
              type="button"
              onClick={() => onOpen(undefined)}
              className="inline-flex items-center gap-1 text-sm text-muted"
            >
              <RiArrowLeftLine size={16} /> Inbox
            </button>
          </div>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="flex min-w-0 items-center gap-2 text-[17px] font-medium tracking-[-0.01em]">
                <span className="truncate font-mono">
                  <Visible text={item.action.tool_name} />
                </span>
              </h2>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
                <span className="text-ink">
                  <Visible text={item.source.name} />
                </span>
                {item.source.kind === "daemon" ? (
                  // The full fingerprint, never a prefix: the name is the daemon's own choice and proves nothing.
                  <span
                    className="font-mono text-[12px]"
                    data-testid="daemon-fingerprint"
                    title="Daemon fingerprint: compare it with the Daemons screen. The name before it is chosen by the daemon."
                  >
                    {groupFingerprint(item.source.id).join(" ")}
                  </span>
                ) : (
                  <Pill tone="muted">HITL</Pill>
                )}
                {item.session?.name && (
                  <span className="inline-block max-w-[320px] truncate align-bottom" title={item.session.name}>
                    · "<Visible text={item.session.name} />"
                  </span>
                )}
                {item.tenant && (
                  <span className="font-mono text-[12px]">
                    · <Visible text={item.tenant} />
                  </span>
                )}
                {item.actor && (
                  <span>
                    · requested by <Visible text={item.actor} className="font-mono text-[12px]" />
                  </span>
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill item={item} />
              {item.delivery && (
                <Pill tone={item.delivery.state === "failed" ? "danger" : "info"}>
                  {item.delivery.state === "failed" ? "answer not delivered" : "sending answer"}
                </Pill>
              )}
              {item.progress && item.progress.required > 1 && (
                <Pill tone="muted">
                  {item.progress.approvals} of {item.progress.required} approvals
                </Pill>
              )}
              {typeof item.risk === "number" && item.risk > 0 && (
                <Pill tone={item.risk >= 70 ? "danger" : item.risk >= 40 ? "warn" : "muted"}>risk {item.risk}</Pill>
              )}
            </div>
          </div>
        </div>

        <div className="space-y-5 px-4 py-4 md:px-6 md:py-5">
          {item.reason && <Reason reason={item.reason} />}

          {hasBidi(argsText) && (
            <Notice tone="danger" title="These args contain bidi controls">
              Text direction overrides can make a command read differently from what runs. They are shown below as
              labeled characters.
            </Notice>
          )}

          {/* Args */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">Args</span>
              <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-faint" title={item.digest}>
                <span className="truncate">{item.digest.slice(0, 23)}…</span>
                <CopyButton value={item.digest} label="Copy action digest" className="h-5 w-5" />
              </span>
            </div>
            {hidden.count > 0 && (
              <div className="mb-2" data-testid="hidden-values">
                <Notice tone="warn" title={hiddenNotice(hidden)}>
                  {hidden.paths.length > 0 && (
                    <span className="font-mono text-[12px]">
                      <Visible text={hidden.paths.join(", ")} />
                    </span>
                  )}
                </Notice>
              </div>
            )}
            <div className="rounded-md border border-border bg-bg/50 px-3.5 py-3" data-testid="args">
              {loading ? (
                <div className="flex items-center gap-2 text-sm text-muted" role="status">
                  <RiLoader4Line size={14} className="animate-spin motion-reduce:animate-none" />
                  Loading full action. The args were too large for the summary; Console fetches them in full and checks
                  them against the digest before they can be answered.
                </div>
              ) : (
                <JsonView
                  value={item.action.args}
                  redacted={item.redacted || hidden.count > 0}
                  redactedTitle={
                    hidden.by === "console"
                      ? "Hidden by Console as a likely credential"
                      : hidden.by === "both"
                        ? "Hidden by the gate's policy or by Console as a likely credential"
                        : "Redacted by the gate before it reached Console"
                  }
                />
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-muted">
              {item.args_fetched &&
                (hidden.count === 0 ? (
                  <span className="inline-flex items-center gap-1 text-success-ink" data-testid="args-verified">
                    <RiCheckLine size={12} /> Full action fetched; it matches its digest
                  </span>
                ) : (
                  // Never a check mark next to values the approver cannot see.
                  <span data-testid="args-verified">
                    Full action fetched and checked against its digest, which also covers the hidden values you cannot
                    see here.
                  </span>
                ))}
              {(item.redacted || hidden.count > 0) && !item.can_edit && (
                <span>
                  Edit is not offered while values are hidden: an edit replaces the whole args and would overwrite the
                  hidden values with placeholders.
                </span>
              )}
              {item.action.call_id && (
                <span>
                  call <Visible text={item.action.call_id} className="font-mono" />
                </span>
              )}
              {item.requested_at && <span>requested {relativeTime(item.requested_at, now)}</span>}
            </div>
          </div>

          {item.session && <SessionContext session={item.session} approvalId={item.approval_id} />}

          {item.decision && (
            <Notice tone={item.decision.answer === "approve" ? "ok" : "danger"}>
              {item.decision.answer === "approve" ? "Approved" : "Denied"} by{" "}
              <span className="font-medium" data-testid="decided-by">
                <Visible text={personLabel(item.decision.person ?? item.decision.by, me.by)} />
              </span>
              {item.decision.reason ? (
                <>
                  : <Visible text={item.decision.reason} newlines />
                </>
              ) : null}{" "}
              <span className="opacity-80">{relativeTime(item.decision.at, now)}</span>
              {item.decision.actor && (
                <>
                  {" "}
                  (the daemon echoes <Visible text={item.decision.actor} />, a claim it did not verify)
                </>
              )}
            </Notice>
          )}

          {outcome && <OutcomeNotice outcome={outcome} onRetry={() => setOutcome(null)} />}

          {/* Reason input */}
          {item.status === "pending" && perms.approve && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className={cn(item.source.kind === "daemon" && "sm:col-span-2")}>
                <label htmlFor="reason" className="label">
                  Reason (optional, kept in the receipt)
                </label>
                <textarea
                  id="reason"
                  ref={reasonRef}
                  className="field min-h-[60px] resize-y"
                  rows={2}
                  maxLength={2000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={!answerable}
                />
              </div>
              {item.source.kind === "hitl" && (
                <div>
                  <label htmlFor="message" className="label">
                    Message to the model, on deny (optional)
                  </label>
                  <textarea
                    id="message"
                    className="field min-h-[60px] resize-y"
                    rows={2}
                    maxLength={2000}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    disabled={!answerable}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Actions, pinned (phone: above the bottom bar) */}
      {item.status === "pending" && (
        <div className="shrink-0 border-t border-border bg-surface px-4 py-3 md:px-6" data-testid="answer-bar">
          {block || expired ? (
            <p
              className="flex items-start gap-2 text-sm text-muted"
              role="status"
              data-block={expired ? "expired" : block?.code}
            >
              <RiErrorWarningLine size={16} className="mt-0.5 shrink-0" />
              {expired ? "Expired. The source's own timeout denies it." : <Visible text={block!.text} newlines />}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
              <span
                className={cn(
                  "font-mono text-[12.5px] tabular-nums",
                  u === "urgent" ? "text-danger-ink" : u === "soon" ? "text-warning-ink" : "text-muted",
                )}
              >
                Expires in {formatCountdown(ms)}
              </span>
              <label className="hidden items-center gap-1.5 text-xs text-muted sm:inline-flex">
                <input
                  type="checkbox"
                  checked={andNext}
                  onChange={(e) => {
                    setAndNext(e.target.checked);
                    writeFlag(APPROVE_AND_NEXT, e.target.checked);
                  }}
                  className="accent-ink"
                />
                Then open the next one
              </label>
              {hidden.count > 0 && mayApprove && (
                <label
                  className="flex w-full items-start gap-2 text-sm text-warning-ink sm:order-last"
                  data-testid="hidden-ack"
                >
                  <input
                    ref={ackRef}
                    type="checkbox"
                    className="mt-0.5 accent-ink"
                    checked={ackHidden}
                    onChange={(e) => setAckHidden(e.target.checked)}
                  />
                  <span>{hiddenAcknowledgement(hidden)}</span>
                </label>
              )}
              {restrictionNote(item) && (
                <p className="w-full text-xs text-muted sm:order-last" data-testid="answer-restriction">
                  {restrictionNote(item)}
                </p>
              )}
              <div className="ml-auto flex w-full items-center gap-2 sm:w-auto">
                {armed && (
                  <span className="hidden text-xs text-muted lg:inline">
                    <Kbd>↵</Kbd> to {armed}, <Kbd>esc</Kbd> to cancel
                  </span>
                )}
                {item.can_edit && mayApprove && (
                  <Button variant="ghost" size="sm" onClick={() => setEditing(true)} disabled={!answerable}>
                    <RiEditLine size={15} /> Edit{" "}
                    <span className="hidden sm:inline">
                      <Kbd>e</Kbd>
                    </span>
                  </Button>
                )}
                {mayDeny && (
                  <Button
                    variant={armed === "deny" ? "danger" : "secondary"}
                    size="md"
                    className="flex-1 sm:flex-none"
                    onClick={() => void send("deny")}
                    ref={denyRef}
                    data-answer="deny"
                    // Focus moved here by hand while Approve was armed: disarm, so nothing claims another answer.
                    onFocus={() => setArmed((a) => (a === "approve" ? null : a))}
                    loading={busy && armed !== "approve"}
                    disabled={!answerable}
                    data-armed={armed === "deny" || undefined}
                  >
                    <RiCloseLine size={16} /> Deny{" "}
                    <span className="hidden sm:inline">
                      <Kbd>d</Kbd>
                    </span>
                  </Button>
                )}
                {mayApprove && (
                  <Button
                    variant="primary"
                    size="md"
                    className={cn(
                      "flex-1 sm:flex-none",
                      armed === "approve" && "ring-2 ring-ink/30 ring-offset-2 ring-offset-surface",
                    )}
                    onClick={() => void send("approve")}
                    ref={approveRef}
                    data-answer="approve"
                    onFocus={() => setArmed((a) => (a === "deny" ? null : a))}
                    loading={busy && armed === "approve"}
                    disabled={!answerable || !ready}
                    data-armed={armed === "approve" || undefined}
                  >
                    <RiCheckLine size={16} /> Approve{" "}
                    <span className="hidden sm:inline">
                      <Kbd>a</Kbd>
                    </span>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {editing && item.can_edit && (
        <EditArgs
          original={item.action.args}
          onClose={() => setEditing(false)}
          busy={busy}
          onApprove={(edited) => void send("approve", edited)}
        />
      )}
    </div>
  );
}

function StatusPill({ item }: { item: InboxItem }) {
  const tones: Record<string, "warn" | "ok" | "danger" | "muted"> = {
    pending: "warn",
    approved: "ok",
    denied: "danger",
    expired: "muted",
    cancelled: "muted",
  };
  return <Pill tone={tones[item.status] ?? "muted"}>{item.status}</Pill>;
}

/** Policy text and agent text look different (DESIGN 6.4); agent text never renders as links or markdown. */
function Reason({ reason }: { reason: NonNullable<InboxItem["reason"]> }) {
  if (reason.from === "policy")
    return (
      <div
        className="flex items-start gap-2.5 rounded-md border border-border-strong/70 bg-surface-2/60 px-3.5 py-2.5 text-sm text-ink"
        data-reason="policy"
      >
        <RiShieldLine size={16} className="mt-0.5 shrink-0" />
        <p className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium">Policy: </span>
          <Visible text={reason.text} newlines />
        </p>
      </div>
    );
  return (
    <div className="flex items-start gap-2.5 border-l-2 border-border-strong py-0.5 pl-3 text-sm" data-reason="agent">
      <RiRobot2Line size={15} className="mt-0.5 shrink-0 text-muted" />
      <p className="min-w-0 whitespace-pre-wrap text-ink/85 [overflow-wrap:anywhere]">
        <span className="text-muted">Agent says: </span>
        <Visible text={reason.text} newlines />
      </p>
    </div>
  );
}

function OutcomeNotice({ outcome, onRetry }: { outcome: Outcome; onRetry: () => void }) {
  if ("error" in outcome) {
    const e = describeError(outcome.error);
    if (e.code === "console.digest_mismatch")
      return (
        <Notice tone="warn" title="The action changed since you opened it">
          Console reloaded it. Review the args again before answering.
        </Notice>
      );
    return <ErrorState error={outcome.error} />;
  }
  const { result } = outcome;
  const err = result.error;
  switch (result.outcome) {
    case "decided":
      return <Notice tone="ok">Answered. The source confirmed the decision and a receipt was recorded.</Notice>;
    case "accepted":
      return <Notice tone="ok">Your answer counts. The source needs more approvals before it decides.</Notice>;
    case "sending":
      return (
        <Notice tone="info">
          Your answer is saved and being delivered; Console retries until it arrives or expires.
        </Notice>
      );
    case "conflict":
      return (
        <Notice tone="warn" title="Already decided">
          {result.item.decision ? (
            <>
              {result.item.decision.answer === "approve" ? "Approved" : "Denied"} by{" "}
              <span className="font-mono">
                <Visible text={personLabel(result.item.decision.person ?? result.item.decision.by)} />
              </span>{" "}
              before your answer arrived.
            </>
          ) : (
            "Someone else answered first."
          )}
        </Notice>
      );
    case "rejected":
      return (
        <Notice tone="danger" title="The source refused the answer">
          {err ? <Visible text={err.message} newlines /> : null}
          {err && <span className="ml-1 font-mono text-[11.5px] opacity-80">{err.code}</span>}
          {err?.code === "hitl.identity_unavailable" && (
            <button type="button" onClick={onRetry} className="mt-1.5 block font-medium underline underline-offset-4">
              Try again
            </button>
          )}
        </Notice>
      );
    default:
      return (
        <Notice tone="danger" title="Not delivered">
          The answer did not reach the source before the approval expired. Nothing was assumed approved; the source's
          own timeout denies it.
        </Notice>
      );
  }
}

/** The session's last messages and tool calls, one click to the full session (DESIGN 6.4). */
function SessionContext({ session, approvalId }: { session: NonNullable<InboxItem["session"]>; approvalId: string }) {
  const { client } = useApp();
  const recent = useQuery({
    queryKey: ["inbox-context", session.daemon_id, session.session_id],
    queryFn: async () => {
      const { cursor } = await client.sessions.get(session.daemon_id, session.session_id);
      const after = Math.max(0, cursor.latest_seq - 80);
      const page = await client.sessions.events(session.daemon_id, session.session_id, { after_seq: after, limit: 80 });
      return foldConversation(page.events as never).filter(
        (r) => !(r.kind === "approval" && r.approval_id === approvalId),
      );
    },
    staleTime: 10_000,
    retry: false,
  });
  const rows = useMemo(
    () => (recent.data ?? []).filter((r) => r.kind === "message" || r.kind === "tool").slice(-5),
    [recent.data],
  );
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-xs font-medium text-muted">Recent in this session</span>
        <Link
          to="/sessions/$daemonId/$sessionId"
          params={{ daemonId: session.daemon_id, sessionId: session.session_id }}
          className="inline-flex items-center gap-1 text-xs font-medium text-ink underline-offset-4 hover:underline"
        >
          Open session <RiExternalLinkLine size={12} />
        </Link>
      </div>
      <div className="rounded-md border border-border">
        {recent.isPending ? (
          <div className="space-y-2 p-3">
            <Skeleton className="h-3 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        ) : rows.length === 0 ? (
          <p className="px-3 py-2.5 text-sm text-muted">
            {recent.error ? "The session's events could not be read." : "No messages or tool calls yet."}
          </p>
        ) : (
          rows.map((r) => <ContextRow key={r.key} row={r} />)
        )}
      </div>
    </div>
  );
}

function ContextRow({ row }: { row: ConversationRow }) {
  if (row.kind === "message")
    return (
      <div className="grid grid-cols-[72px_1fr] gap-3 border-t border-border px-3 py-2 text-sm first:border-t-0">
        <span className="text-xs text-muted">{row.role}</span>
        <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
          <Visible text={row.content} />
          {row.truncations.length > 0 && <span className="ml-1 text-xs text-warning-ink">(truncated)</span>}
        </span>
      </div>
    );
  if (row.kind === "tool")
    return (
      <div className="grid grid-cols-[72px_1fr_auto] items-center gap-3 border-t border-border px-3 py-2 text-sm first:border-t-0">
        <span className="text-xs text-muted">tool</span>
        <span className="min-w-0 truncate font-mono text-[12.5px]">
          <Visible text={row.tool_name} />{" "}
          <span className="text-muted">
            <Visible text={JSON.stringify(row.args) ?? ""} />
          </span>
        </span>
        <span className={cn("text-xs", row.status === "failed" ? "text-danger-ink" : "text-muted")}>{row.status}</span>
      </div>
    );
  return null;
}

/** Edit opens a JSON editor on the args (only when `can_edit`), then shows the diff before sending (DESIGN 6.3). */
function EditArgs({
  original,
  onClose,
  onApprove,
  busy,
}: {
  original: unknown;
  onClose: () => void;
  onApprove: (edited: unknown) => void;
  busy: boolean;
}) {
  const before = pretty(original);
  const [text, setText] = useState(before);
  const [stage, setStage] = useState<"edit" | "review">("edit");
  const parsed = parseJson(text);
  const after = parsed.ok ? pretty(parsed.value) : text;
  const diff = useMemo(() => diffLines(before, after), [before, after]);
  const changed = diff.some((d) => d.op !== "same");
  return (
    <Dialog
      open
      onClose={onClose}
      title={stage === "edit" ? "Edit the args" : "Review the change"}
      className="w-[min(760px,calc(100vw-32px))]"
      footer={
        stage === "edit" ? (
          <>
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" disabled={!parsed.ok || !changed} onClick={() => setStage("review")}>
              Review diff
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={() => setStage("edit")}>
              Back
            </Button>
            <Button size="sm" loading={busy} onClick={() => parsed.ok && onApprove(parsed.value)}>
              <RiCheckLine size={15} /> Approve with these args
            </Button>
          </>
        )
      }
    >
      {stage === "edit" ? (
        <>
          <p className="mb-2 text-sm text-muted">The edited args replace the original ones in full when you approve.</p>
          <textarea
            className="field min-h-[280px] font-mono text-[12.5px]"
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Args as JSON"
          />
          {!parsed.ok && <p className="mt-1.5 text-xs text-danger-ink">{parsed.error}</p>}
        </>
      ) : (
        <div className="json overflow-x-auto rounded-md border border-border" data-testid="args-diff">
          {diff.map((d, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              key={i}
              className={cn(
                "flex whitespace-pre-wrap px-3 [overflow-wrap:anywhere]",
                d.op === "add" && "bg-success-soft text-success-ink",
                d.op === "del" && "bg-danger-soft text-danger-ink",
              )}
            >
              <span className="w-4 shrink-0 select-none opacity-60">
                {d.op === "add" ? "+" : d.op === "del" ? "-" : " "}
              </span>
              <Visible text={d.text} tabs />
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Not persisted.
  }
}
