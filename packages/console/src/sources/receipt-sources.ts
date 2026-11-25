import { fileReceipts, type Receipt, verifyReceipts } from "@viewportai/hitl";
import type { Principal } from "../auth/principal.js";
import { canSeeTenant } from "../auth/principal.js";
import { ConsoleError } from "../errors.js";
import type { ConsoleChain, ReceiptFilter } from "../receipts/chain.js";
import type { SourceRecord, SourceRegistry } from "./registry.js";

/** The source id of Console's own chain in the receipts routes (DESIGN 12). */
export const CONSOLE_CHAIN = "console";

export interface ReceiptQuery {
  kind?: string;
  approval_id?: string;
  by?: string;
  after_seq?: number;
  limit?: number;
  tenant?: string;
}

export interface VerifyView {
  ok: boolean;
  count: number;
  head: { seq: number; digest: string } | null;
  error?: { seq: number; reason: string };
  /** Whether a pinned anchor was checked: the UI says "Verified against anchor" only when true. */
  anchor_checked: boolean;
  /** The exact command to verify independently. */
  command: string | null;
}

const matches = (r: Receipt, q: ReceiptQuery, principal: Principal): boolean =>
  (q.kind === undefined || r.kind === q.kind) &&
  (q.approval_id === undefined || r.approval_id === q.approval_id) &&
  (q.by === undefined || r.by === q.by) &&
  (q.tenant === undefined || r.tenant === q.tenant) &&
  canSeeTenant(principal, (r.tenant as string | undefined) ?? null);

/**
 * Receipt chains (DESIGN 8.2): Console's own, and external HITL JSONL files opened read-only with `fileReceipts`.
 * Verified on read with `verifyReceipts`; filtered by tenant for scoped principals. HITL SQLite and Postgres
 * stores wait for HITL's read-only store opening (H2) and tenant filters (H8).
 */
export class ReceiptSources {
  constructor(
    private readonly chain: ConsoleChain,
    private readonly sources: SourceRegistry,
  ) {}

  #source(id: string): SourceRecord {
    return this.sources.require(id, "receipts");
  }

  async list(sourceId: string, principal: Principal, query: ReceiptQuery): Promise<Receipt[]> {
    const limit = Math.min(query.limit ?? 100, 1000);
    if (sourceId === CONSOLE_CHAIN) {
      const scope =
        query.tenant === undefined
          ? principal.tenants
          : principal.tenants === null || principal.tenants.includes(query.tenant)
            ? [query.tenant]
            : [];
      const filter: ReceiptFilter = { scope, limit };
      if (query.kind !== undefined) filter.kind = query.kind;
      if (query.approval_id !== undefined) filter.approval_id = query.approval_id;
      if (query.by !== undefined) filter.by = query.by;
      if (query.after_seq !== undefined) filter.after_seq = query.after_seq;
      return this.chain.list(filter);
    }
    const source = this.#source(sourceId);
    const out: Receipt[] = [];
    for await (const r of fileReceipts(String(source.config.path)).read((query.after_seq ?? 0) + 1)) {
      if (r.seq <= (query.after_seq ?? 0)) continue;
      if (matches(r, query, principal)) out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }

  async verify(sourceId: string): Promise<VerifyView> {
    if (sourceId === CONSOLE_CHAIN) {
      const result = await this.chain.verify();
      return { ...result, anchor_checked: false, command: null };
    }
    const source = this.#source(sourceId);
    const anchor = source.config.anchor as string | undefined;
    const file = String(source.config.path);
    let result: Awaited<ReturnType<typeof verifyReceipts>>;
    try {
      result = await verifyReceipts(fileReceipts(file).read(), anchor ? { anchor } : {});
    } catch (cause) {
      throw new ConsoleError("console.source_unreachable", "The receipts file could not be read.", { cause });
    }
    return {
      ...result,
      anchor_checked: anchor !== undefined && result.ok,
      command: `viewport-hitl receipts verify ${JSON.stringify(file)}${anchor ? ` --anchor ${anchor}` : ""}`,
    };
  }
}
