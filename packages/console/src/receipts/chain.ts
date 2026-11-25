import fs from "node:fs";
import { type Receipt, type ReceiptEntry, ReceiptLog, type ReceiptStore, verifyReceipts } from "@viewportai/hitl";
import { type Clock, isoNow } from "../clock.js";
import { ConsoleError } from "../errors.js";
import type { IdGenerator } from "../ids.js";
import { type Database, json, parseJson, type SqlValue } from "../store/db.js";
import { hasLoneSurrogate } from "../util/text.js";

/** Console's own chain: HITL's `ReceiptStore` over the `receipts` table, compare-and-set on the head (DESIGN 8.1). */
export class SqliteReceiptStore implements ReceiptStore {
  constructor(private readonly db: Database) {}

  async append(receipt: Receipt, expectedHead: string | null): Promise<Receipt | { conflict: true; current: null }> {
    return this.db.tx(() => {
      const head = this.#head();
      if ((head?.digest ?? null) !== expectedHead || receipt.seq !== (head?.seq ?? 0) + 1)
        return { conflict: true as const, current: null };
      this.db.run(
        `INSERT INTO receipts (seq, id, op_id, kind, approval_id, tenant, by, at, entry_digest, entry)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        receipt.seq,
        receipt.id,
        typeof receipt.op_id === "string" ? receipt.op_id : null,
        receipt.kind,
        receipt.approval_id ?? null,
        receipt.tenant ?? null,
        receipt.by ?? null,
        receipt.at,
        receipt.entry_digest,
        json(receipt),
      );
      return receipt;
    });
  }

  #head(): { seq: number; digest: string } | null {
    const row = this.db.get<{ seq: number; entry_digest: string }>(
      "SELECT seq, entry_digest FROM receipts ORDER BY seq DESC LIMIT 1",
    );
    return row ? { seq: row.seq, digest: row.entry_digest } : null;
  }

  async head(): Promise<{ seq: number; digest: string } | null> {
    return this.#head();
  }

  async *read(fromSeq = 1): AsyncIterable<Receipt> {
    let after = fromSeq - 1;
    for (;;) {
      const rows = this.db.all<{ seq: number; entry: string }>(
        "SELECT seq, entry FROM receipts WHERE seq > ? ORDER BY seq LIMIT 500",
        after,
      );
      for (const row of rows) yield parseJson<Receipt>(row.entry);
      if (rows.length < 500) return;
      after = rows.at(-1)!.seq;
    }
  }
}

/** Kinds Console writes. `operator_action` is HITL request H1; HITL's chain rules seal and verify it unchanged. */
export type ConsoleReceiptKind = "approval_response" | "approval_decided" | "operator_action";

export interface ReceiptFilter {
  kind?: string;
  approval_id?: string;
  by?: string;
  after_seq?: number;
  limit?: number;
  /** Tenant scope: `null` sees everything; a list sees only those tenants' entries (DESIGN 3.6). */
  scope: readonly string[] | null;
}

/** Throws unless every string in `value` is well formed (canonical JSON refuses lone surrogates, DESIGN 8.1). */
function assertCanonicalText(value: unknown, path = "entry"): void {
  if (typeof value === "string") {
    if (hasLoneSurrogate(value))
      throw new ConsoleError("console.invalid_request", `${path} has a lone surrogate.`, { details: { path } });
    return;
  }
  if (typeof value === "number" && !Number.isInteger(value))
    throw new ConsoleError("console.invalid_request", `${path} is not an integer (receipts have no floats).`);
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) assertCanonicalText(v, `${path}[${i}]`);
  } else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) assertCanonicalText(v, `${path}.${k}`);
}

/**
 * Console's receipt chain: every answer and control action, in `hitl/receipt/v1` entries sealed by HITL's
 * `ReceiptLog`. Each entry carries an `op_id` (the outbox id or the request id): a repeat with the same `op_id`
 * returns the stored entry instead of appending (DESIGN 3.7).
 */
export class ConsoleChain {
  readonly store: SqliteReceiptStore;
  readonly #log: ReceiptLog;
  readonly #inflight = new Map<string, Promise<Receipt>>();

  constructor(
    private readonly db: Database,
    clock: Clock,
    ids: IdGenerator,
  ) {
    this.store = new SqliteReceiptStore(db);
    this.#log = new ReceiptLog(
      this.store,
      () => ids.next("rcp"),
      () => isoNow(clock),
    );
  }

  byOpId(opId: string): Receipt | undefined {
    const row = this.db.get<{ entry: string }>("SELECT entry FROM receipts WHERE op_id = ?", opId);
    return row ? parseJson<Receipt>(row.entry) : undefined;
  }

  /** Append once per `opId`. Strings are validated first, so a throw never follows an effect. */
  async append(opId: string, entry: Omit<ReceiptEntry, "kind"> & { kind: ConsoleReceiptKind }): Promise<Receipt> {
    const existing = this.byOpId(opId);
    if (existing) return existing;
    const running = this.#inflight.get(opId);
    if (running) return running;
    const full = { ...entry, op_id: opId } as unknown as ReceiptEntry;
    assertCanonicalText(full);
    const promise = this.#log.append(full).finally(() => this.#inflight.delete(opId));
    this.#inflight.set(opId, promise);
    return promise;
  }

  list(filter: ReceiptFilter): Receipt[] {
    const params: SqlValue[] = [filter.after_seq ?? 0];
    const where = ["seq > ?"];
    if (filter.scope !== null) {
      if (filter.scope.length === 0) return [];
      where.push(`tenant IN (${filter.scope.map(() => "?").join(", ")})`);
      params.push(...filter.scope);
    }
    for (const key of ["kind", "approval_id", "by"] as const) {
      const value = filter[key];
      if (value !== undefined) {
        where.push(`${key} = ?`);
        params.push(value);
      }
    }
    return this.db
      .all<{ entry: string }>(
        `SELECT entry FROM receipts WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`,
        ...params,
        Math.min(filter.limit ?? 100, 1000),
      )
      .map((r) => parseJson<Receipt>(r.entry));
  }

  verify(anchor?: string) {
    return verifyReceipts(this.store.read(), anchor === undefined ? {} : { anchor });
  }

  /** The head to anchor outside Console (DESIGN 8.1 `receipts anchor`). */
  async anchor(): Promise<{ seq: number; digest: string; at: string } | null> {
    const head = await this.store.head();
    return head ? { ...head, at: new Date().toISOString() } : null;
  }

  /** Append the current head as one JSON line to a file outside Console (`receipts.anchor_to`). */
  async anchorTo(file: string): Promise<{ seq: number; digest: string; at: string } | null> {
    const head = await this.anchor();
    if (head) fs.appendFileSync(file, `${JSON.stringify(head)}\n`, { mode: 0o600 });
    return head;
  }
}
