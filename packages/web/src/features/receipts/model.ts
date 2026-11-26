import type { Receipt } from "@viewportai/console/client";

/** Receipt helpers (DESIGN 8.2): filters, lifecycle grouping, the canonical form that is hashed. */

export const LIFECYCLE_ORDER = ["decision", "approval_requested", "approval_response", "approval_decided", "executed"];

export const RANGE_MS: Record<string, number | undefined> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  all: undefined,
};

export function toolOf(r: Receipt): string | undefined {
  const action = r.action as { tool?: string } | string | undefined;
  if (action && typeof action === "object" && typeof action.tool === "string") return action.tool;
  return undefined;
}

/** What the entry says happened, in one word: the answer, the status, the effect or the operator action. */
export function resultOf(r: Receipt): string {
  if (typeof r.answer === "string") return r.answer;
  if (typeof r.status === "string") return r.status;
  if (typeof r.effect === "string") return r.effect;
  if (typeof r.action === "string") return r.action;
  if (typeof r.ok === "boolean") return r.ok ? "ok" : "failed";
  return "";
}

export interface ReceiptFilter {
  tool?: string;
  status?: string;
  range?: string;
  now?: number;
}

export function filterReceipts(list: readonly Receipt[], f: ReceiptFilter): Receipt[] {
  const window = f.range ? RANGE_MS[f.range] : undefined;
  const since = window !== undefined ? (f.now ?? Date.now()) - window : undefined;
  return list.filter(
    (r) =>
      (!f.tool || toolOf(r) === f.tool) &&
      (!f.status || resultOf(r) === f.status) &&
      (since === undefined || Date.parse(r.at) >= since),
  );
}

export interface Lifecycle {
  approval_id: string;
  entries: Receipt[];
  tool?: string;
  outcome?: string;
  last_at: string;
}

/** Group by `approval_id` into a lifecycle: decision, requested, responses, decided, executed (DESIGN 8.2). */
export function lifecycles(list: readonly Receipt[]): { groups: Lifecycle[]; other: Receipt[] } {
  const map = new Map<string, Receipt[]>();
  const other: Receipt[] = [];
  for (const r of list) {
    if (typeof r.approval_id !== "string") {
      other.push(r);
      continue;
    }
    const g = map.get(r.approval_id);
    if (g) g.push(r);
    else map.set(r.approval_id, [r]);
  }
  const rank = (k: string) => {
    const i = LIFECYCLE_ORDER.indexOf(k);
    return i === -1 ? LIFECYCLE_ORDER.length : i;
  };
  const groups = [...map.entries()].map(([approval_id, entries]) => {
    const sorted = [...entries].sort(
      (a, b) => rank(a.kind) - rank(b.kind) || a.at.localeCompare(b.at) || a.seq - b.seq,
    );
    const decided = [...sorted].reverse().find((e) => e.kind === "approval_decided");
    const tool = sorted.map(toolOf).find(Boolean);
    return {
      approval_id,
      entries: sorted,
      ...(tool ? { tool } : {}),
      ...(decided ? { outcome: resultOf(decided) } : {}),
      last_at: sorted
        .map((e) => e.at)
        .sort()
        .at(-1)!,
    };
  });
  groups.sort((a, b) => b.last_at.localeCompare(a.last_at));
  return { groups, other };
}

/** The entry as hashed: every field except the two digests (`entry_digest` covers this plus `prev_digest`). */
export function hashedFields(r: Receipt): Record<string, unknown> {
  const { entry_digest: _e, prev_digest: _p, ...rest } = r;
  return rest;
}

/** Which chain an entry belongs to: its tenant, or the default chain. */
export const chainOf = (r: Receipt): string | null => (typeof r.tenant === "string" ? r.tenant : null);

export const toJsonl = (list: readonly Receipt[]) => `${list.map((r) => JSON.stringify(r)).join("\n")}\n`;
