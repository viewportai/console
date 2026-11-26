import { fileReceipts, type Receipt, type ReceiptStore, verifyReceipts } from "@viewportai/hitl";
import { canSeeTenant, type Principal } from "../auth/principal.js";
import { ConsoleError } from "../errors.js";
import type { ConsoleChain } from "../receipts/chain.js";
import type { HitlStores } from "./hitl-store.js";
import type { SourceRecord, SourceRegistry } from "./registry.js";

/** The source id of Console's own chains in the receipts routes (DESIGN 12). */
export const CONSOLE_CHAIN = "console";

export interface ReceiptQuery {
  kind?: string;
  approval_id?: string;
  by?: string;
  after_seq?: number;
  limit?: number;
  /** One tenant's chain. Without it: every chain the principal may see. */
  tenant?: string;
}

export interface ChainVerify {
  /** `null`: the default (tenant-less) chain. */
  chain: string | null;
  ok: boolean;
  count: number;
  head: { seq: number; digest: string } | null;
  error?: { seq: number; reason: string };
}

export interface VerifyView extends ChainVerify {
  /** Every visible chain, verified on its own (DESIGN 8.2 per-tenant chains). The top level is the first. */
  chains: ChainVerify[];
  /** Whether a pinned anchor was checked: the UI says "Verified against anchor" only when true. */
  anchor_checked: boolean;
  /** The exact command to verify independently. */
  command: string | null;
}

const matches = (r: Receipt, q: ReceiptQuery): boolean =>
  (q.kind === undefined || r.kind === q.kind) &&
  (q.approval_id === undefined || r.approval_id === q.approval_id) &&
  (q.by === undefined || r.by === q.by);

/**
 * Receipt chains (DESIGN 8.2): Console's own, and external HITL JSONL files opened read-only with `fileReceipts`,
 * each with its default chain and one chain per tenant. Verified on read with `verifyReceipts`; scoped principals
 * see only their tenants' chains. HITL SQLite and Postgres stores wait for HITL's read-only store opening (H2).
 */
export class ReceiptSources {
  constructor(
    private readonly chain: ConsoleChain,
    private readonly sources: SourceRegistry,
    private readonly stores: HitlStores,
  ) {}

  async #store(sourceId: string): Promise<{ store: ReceiptStore; source?: SourceRecord }> {
    if (sourceId === CONSOLE_CHAIN) return { store: this.chain.store };
    const source = this.sources.require(sourceId, ["receipts", "hitl_store"]);
    if (source.kind === "receipts" && typeof source.config.path === "string")
      return { store: fileReceipts(source.config.path), source };
    const hitl = await this.stores.get(source);
    if (!hitl.receipts)
      throw new ConsoleError(
        "console.not_supported",
        "This HITL store keeps no receipts; register its receipts file instead.",
      );
    return { store: hitl.receipts, source };
  }

  /** The chains a principal may see, optionally narrowed to one tenant. */
  async #chains(store: ReceiptStore, principal: Principal, tenant?: string): Promise<(string | null)[]> {
    const all: (string | null)[] = [null, ...((await store.chains?.()) ?? [])];
    return all.filter((c) => (tenant === undefined || c === tenant) && canSeeTenant(principal, c));
  }

  async list(sourceId: string, principal: Principal, query: ReceiptQuery): Promise<Receipt[]> {
    const limit = Math.min(query.limit ?? 100, 1000);
    const { store } = await this.#store(sourceId);
    const out: Receipt[] = [];
    try {
      for (const chain of await this.#chains(store, principal, query.tenant)) {
        for await (const r of store.read({ chain, fromSeq: (query.after_seq ?? 0) + 1 })) {
          if (matches(r, query)) out.push(r);
          if (out.length >= limit * 4) break;
        }
      }
    } catch (cause) {
      if (cause instanceof ConsoleError) throw cause;
      throw new ConsoleError("console.source_unreachable", "The receipts could not be read.", { cause });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).slice(0, limit);
  }

  async verify(sourceId: string, principal: Principal, tenant?: string): Promise<VerifyView> {
    const { store, source } = await this.#store(sourceId);
    const anchor = source?.config.anchor as string | undefined;
    const chains: ChainVerify[] = [];
    try {
      for (const chain of await this.#chains(store, principal, tenant)) {
        // A pinned anchor belongs to the default chain.
        const result = await verifyReceipts(store.read({ chain }), anchor && chain === null ? { anchor } : {});
        chains.push({ chain, ...result });
      }
    } catch (cause) {
      throw new ConsoleError("console.source_unreachable", "The receipts could not be read.", { cause });
    }
    const first = chains[0] ?? { chain: null, ok: true, count: 0, head: null };
    const broken = chains.find((c) => !c.ok);
    const file = source && typeof source.config.path === "string" ? source.config.path : undefined;
    return {
      ...first,
      ok: broken === undefined,
      ...(broken?.error ? { error: broken.error } : {}),
      chains,
      anchor_checked: anchor !== undefined && chains.some((c) => c.chain === null && c.ok),
      command: file
        ? `viewport-hitl receipts verify ${JSON.stringify(file)}${anchor ? ` --anchor ${anchor}` : ""}`
        : null,
    };
  }
}
