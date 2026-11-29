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
  /** With `tenant` (one chain): receipts after this seq. Across chains, use `after`. */
  after_seq?: number;
  /** The opaque `next` of the previous page: a seq per chain, stable across chains. */
  after?: string;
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

/** The most receipts one page scans per chain before it returns what it has, with a cursor to continue. */
const MAX_SCAN = 10_000;

const order = (a: Receipt, b: Receipt): number => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

const encodeCursor = (c: Record<string, number>): string => Buffer.from(JSON.stringify(c)).toString("base64url");

function decodeCursor(text: string | undefined): Record<string, number> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed))
        if (Number.isSafeInteger(v) && (v as number) >= 0) out[k] = v as number;
      return out;
    }
  } catch {
    // fall through
  }
  throw new ConsoleError("console.invalid_request", "after is not a receipts cursor.");
}

const matches = (r: Receipt, q: ReceiptQuery): boolean =>
  (q.kind === undefined || r.kind === q.kind) &&
  (q.approval_id === undefined || r.approval_id === q.approval_id) &&
  (q.by === undefined || r.by === q.by);

/**
 * Receipt chains (DESIGN 8.2): Console's own, and external HITL JSONL files opened read-only with `fileReceipts`,
 * each with its default chain and one chain per tenant. Verified on read with `verifyReceipts`; scoped principals
 * see only their tenants' chains. HITL SQLite and Postgres stores wait for HITL's read-only store opening (DESIGN 6.1).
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
      return { store: fileReceipts(this.sources.root(source)), source };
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

  /**
   * One page across every visible chain, in `(at, id)` order. Each chain is read in seq order and merged, so the
   * page is a prefix of every chain and the cursor (the last seq taken or scanned per chain) never skips a receipt.
   */
  async list(
    sourceId: string,
    principal: Principal,
    query: ReceiptQuery,
  ): Promise<{ receipts: Receipt[]; next: string | null }> {
    const limit = Math.min(query.limit ?? 100, 1000);
    const cursor = decodeCursor(query.after);
    const { store } = await this.#store(sourceId);
    const heads: { key: string; items: Receipt[]; scanned: number; more: boolean }[] = [];
    try {
      const chains = await this.#chains(store, principal, query.tenant);
      for (const chain of chains) {
        const key = chain ?? "";
        const from = cursor[key] ?? (chains.length === 1 ? (query.after_seq ?? 0) : 0);
        const head = { key, items: [] as Receipt[], scanned: from, more: false };
        let seen = 0;
        for await (const r of store.read({ chain, fromSeq: from + 1 })) {
          if (head.items.length >= limit || seen >= MAX_SCAN) {
            head.more = true;
            break;
          }
          seen++;
          head.scanned = r.seq;
          if (matches(r, query)) head.items.push(r);
        }
        heads.push(head);
      }
    } catch (cause) {
      if (cause instanceof ConsoleError) throw cause;
      throw new ConsoleError("console.source_unreachable", "The receipts could not be read.", { cause });
    }
    const out: Receipt[] = [];
    const taken = new Map<string, number>();
    while (out.length < limit) {
      let best: (typeof heads)[number] | undefined;
      for (const h of heads) {
        const r = h.items[0];
        if (r && (!best || order(r, best.items[0]!) < 0)) best = h;
      }
      if (!best) break;
      const r = best.items.shift()!;
      out.push(r);
      taken.set(best.key, r.seq);
    }
    const next: Record<string, number> = { ...cursor };
    let more = false;
    for (const h of heads) {
      // A chain fully consumed advances past everything it scanned; otherwise up to the last receipt taken.
      if (h.items.length === 0) next[h.key] = h.scanned;
      else if (taken.has(h.key)) next[h.key] = taken.get(h.key)!;
      if (h.items.length > 0 || h.more) more = true;
    }
    return { receipts: out, next: more ? encodeCursor(next) : null };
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
