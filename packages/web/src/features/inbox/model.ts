import type { InboxItem } from "@viewportai/console/client";

/**
 * The inbox's ordering rules (DESIGN 6.4): grouped by source, sorted by `expires_at` within a group, per-source
 * counts, and a cap per group so one noisy or hostile daemon cannot push everything else off the screen.
 */

export interface InboxGroup<T extends InboxItem = InboxItem> {
  source: InboxItem["source"];
  items: T[];
  /** Items beyond the cap (still counted, revealed with "Show N more"). */
  hidden: number;
  total: number;
}

export const GROUP_CAP = 6;

const byExpiry = (a: InboxItem, b: InboxItem) => a.expires_at.localeCompare(b.expires_at) || a.key.localeCompare(b.key);

const byDecidedDesc = (a: InboxItem, b: InboxItem) =>
  (b.decision?.at ?? b.expires_at).localeCompare(a.decision?.at ?? a.expires_at) || a.key.localeCompare(b.key);

/**
 * Group items by source. Groups are ordered by their most urgent item (earliest expiry), so the next deadline is on
 * top, with the source name as the tie-break. `expanded` lists sources shown without the cap.
 */
export function groupInbox<T extends InboxItem>(
  items: readonly T[],
  options: { cap?: number; expanded?: ReadonlySet<string>; recent?: boolean } = {},
): InboxGroup<T>[] {
  const cap = options.cap ?? GROUP_CAP;
  const map = new Map<string, T[]>();
  for (const item of items) {
    const list = map.get(item.source.id);
    if (list) list.push(item);
    else map.set(item.source.id, [item]);
  }
  const groups = [...map.values()].map((list) => {
    const sorted = [...list].sort(options.recent ? byDecidedDesc : byExpiry);
    const open = options.expanded?.has(sorted[0]!.source.id) ?? false;
    const shown = open ? sorted : sorted.slice(0, cap);
    return { source: sorted[0]!.source, items: shown, hidden: sorted.length - shown.length, total: sorted.length };
  });
  return groups.sort((a, b) =>
    options.recent
      ? byDecidedDesc(a.items[0]!, b.items[0]!)
      : a.items[0]!.expires_at.localeCompare(b.items[0]!.expires_at) || a.source.name.localeCompare(b.source.name),
  );
}

/** The keyboard order: visible items, group by group. */
export function flatOrder<T extends InboxItem>(groups: readonly InboxGroup<T>[]): T[] {
  return groups.flatMap((g) => g.items);
}

/** `j`/`k`: the key `delta` steps from `current` (clamped), or the first item when nothing is selected. */
export function step(order: readonly InboxItem[], current: string | undefined, delta: 1 | -1): string | undefined {
  if (order.length === 0) return undefined;
  const i = current === undefined ? -1 : order.findIndex((x) => x.key === current);
  if (i === -1) return order[0]!.key;
  return order[Math.min(order.length - 1, Math.max(0, i + delta))]!.key;
}

/**
 * Approve-and-next: after answering `answered`, the item to open. The one after it in the order taken before the
 * answer, else the one before, else nothing.
 */
export function nextAfter(orderBefore: readonly InboxItem[], answered: string, stillPending: ReadonlySet<string>) {
  const i = orderBefore.findIndex((x) => x.key === answered);
  if (i === -1) return orderBefore.find((x) => stillPending.has(x.key))?.key;
  for (let j = i + 1; j < orderBefore.length; j++)
    if (stillPending.has(orderBefore[j]!.key)) return orderBefore[j]!.key;
  for (let j = i - 1; j >= 0; j--) if (stillPending.has(orderBefore[j]!.key)) return orderBefore[j]!.key;
  return undefined;
}

/** Whether `next` may replace `prev`: an item never goes back from decided to pending (a late or stale copy). */
export function isNotOlder(prev: InboxItem, next: InboxItem): boolean {
  return !(prev.status !== "pending" && next.status === "pending");
}

/** Apply a live `inbox.updated` (or a refetched copy) to a list: replace by key unless it would go backwards. */
export function upsertItem<T extends InboxItem>(list: readonly T[], item: T): T[] {
  const i = list.findIndex((x) => x.key === item.key);
  if (i === -1) return [...list, item];
  if (!isNotOlder(list[i]!, item)) return list as T[];
  const copy = [...list];
  copy[i] = item;
  return copy;
}

/**
 * The copy to show when the list and a direct fetch disagree: a decided copy beats a pending one, otherwise the copy
 * received last (after a digest mismatch the refetch carries the new action and digest).
 */
export function newestCopy(
  a: InboxItem | undefined,
  b: InboxItem | undefined,
  aAt = 0,
  bAt = 0,
): InboxItem | undefined {
  if (!a) return b;
  if (!b) return a;
  if (!isNotOlder(a, b)) return a;
  if (!isNotOlder(b, a)) return b;
  return bAt > aAt ? b : a;
}

/** Why an item cannot be answered right now, in plain words, or undefined when it can. */
export function answerBlock(
  item: InboxItem,
  context: { canApprove: boolean; sourceOnline: boolean; sourceName: string; expiresLabel: string },
): { code: string; text: string } | undefined {
  if (item.status !== "pending") return { code: "decided", text: "This approval is no longer pending." };
  if (!context.canApprove)
    return { code: "role", text: "Your role can read approvals but not answer them. An admin can change that." };
  if (item.blocked?.code === "loading")
    return { code: "loading", text: "Loading full action. It can be answered once it is fetched and verified." };
  if (item.blocked?.code === "digest_mismatch")
    return {
      code: "digest_mismatch",
      text: "The full action did not match its digest. It cannot be approved from Console.",
    };
  if (item.blocked?.code === "action_changed")
    return { code: "action_changed", text: "The action changed under this item. Review the new action." };
  if (item.blocked?.code === "no_reply_channel")
    return { code: "no_reply_channel", text: item.blocked.message || "Answer it where it was requested." };
  if (item.blocked) return { code: item.blocked.code, text: item.blocked.message };
  if (item.source.kind === "daemon" && !context.sourceOnline)
    return {
      code: "offline",
      text: `${context.sourceName} is offline; the approval times out and denies at ${context.expiresLabel}.`,
    };
  if (!item.answerable) return { code: "not_answerable", text: "Console cannot answer this item right now." };
  return undefined;
}

/** What the list shows: one tenant (or all), one source (or all), pending or decided. */
export function filterInbox<T extends InboxItem>(
  items: readonly T[],
  f: { tenant?: string | undefined; source?: string | undefined; view: "pending" | "recent" },
): T[] {
  return items.filter(
    (i) =>
      (f.tenant === undefined || i.tenant === f.tenant) &&
      (f.source === undefined || i.source.id === f.source) &&
      (f.view === "pending" ? i.status === "pending" : i.status !== "pending"),
  );
}

/** The answers an item takes: all of them unless the gate restricts this delivery (hitl `answers`). */
export function allowedAnswers(item: Pick<InboxItem, "answers">): ("approve" | "deny")[] {
  return item.answers && item.answers.length > 0 ? item.answers : ["approve", "deny"];
}

/** Why one answer is missing, in plain words, or undefined when both are offered. */
export function restrictionNote(item: Pick<InboxItem, "answers">): string | undefined {
  const allowed = allowedAnswers(item);
  if (allowed.length === 2) return undefined;
  return allowed[0] === "deny"
    ? "The gate's rule lets this approver deny only; approving needs another approver."
    : "The gate's rule lets this approver approve only; denying is left to another approver.";
}

/**
 * Who decided, as a person: "you" for the signed-in principal, the user or token behind a `console:` id, "this
 * Console" for the daemon's record of Console's own peer. Anything else (a Slack id, a gate's approver) as given.
 */
export function personLabel(by: string, me?: string): string {
  if (me && by === me) return "you";
  if (by.startsWith("console:token:")) return `token ${by.slice("console:token:".length)}`;
  if (by.startsWith("console:")) return by.slice("console:".length);
  if (by.startsWith("peer:vpp_")) return "this Console";
  return by;
}

/** Values hidden from everyone who sees this item, and who hid them. Paths are relative to `action.args`. */
export interface HiddenValues {
  count: number;
  paths: string[];
  by?: "gate" | "console" | "both";
}

/**
 * The item's hidden values, or the ones a refused approval reported (409 `console.not_answerable`,
 * `details.blocked: "hidden_unacknowledged"`), whichever says more.
 */
export function hiddenOf(item: unknown, refusal?: unknown): HiddenValues {
  const read = (v: { hidden?: unknown; hidden_by?: unknown } | undefined): HiddenValues | undefined => {
    const h = v?.hidden as { count?: unknown; paths?: unknown } | undefined;
    if (!h || typeof h.count !== "number") return undefined;
    const paths = Array.isArray(h.paths) ? h.paths.filter((p): p is string => typeof p === "string") : [];
    const by =
      v?.hidden_by === "gate" || v?.hidden_by === "console" || v?.hidden_by === "both" ? v.hidden_by : undefined;
    return { count: h.count, paths, ...(by ? { by } : {}) };
  };
  const own = read(item as { hidden?: unknown }) ?? { count: 0, paths: [] };
  const details = (refusal as { code?: string; details?: { blocked?: unknown } } | undefined) ?? undefined;
  const reported =
    details?.code === "console.not_answerable" && details.details?.blocked === "hidden_unacknowledged"
      ? read(details.details as { hidden?: unknown; hidden_by?: unknown })
      : undefined;
  return reported && reported.count > own.count ? reported : own;
}

/** "2 values hidden by the gate's policy", in the words for who hid them. */
export function hiddenNotice(h: HiddenValues): string {
  const n = `${h.count} ${h.count === 1 ? "value" : "values"} hidden`;
  if (h.by === "gate") return `${n} by the gate's policy before they reached Console`;
  if (h.by === "console") return `${n} by Console as likely credentials`;
  if (h.by === "both") return `${n}, by the gate's policy and by Console as likely credentials`;
  return n;
}

/** The approver's acknowledgement, in plain words about the risk. */
export function hiddenAcknowledgement(h: HiddenValues): string {
  return `Approve with ${h.count} hidden ${h.count === 1 ? "value" : "values"}: I accept that I cannot see ${h.count === 1 ? "it" : "them"}`;
}

/** Whether Approve may be sent: anything hidden needs the approver's explicit acknowledgement first. */
export function approveReady(h: HiddenValues, acknowledged: boolean): boolean {
  return h.count === 0 || acknowledged;
}
