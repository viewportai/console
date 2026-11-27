import type { Approval, HitlStore, Page } from "@viewportai/hitl";
import { ConsoleError } from "../errors.js";
import type { SourceRecord } from "./registry.js";

/**
 * HITL approval and receipt stores opened read-only through `@viewportai/hitl` (DESIGN 6.1): SQLite by path, Postgres by
 * DSN. No migrations run and every write raises `hitl.read_only`; pair Postgres with a read-only database role.
 * Tenant filters run in the store's own query (DESIGN 6.1).
 */
export const isDsn = (target: string): boolean => /^postgres(ql)?:\/\//i.test(target);

export async function openHitlStore(target: string): Promise<HitlStore> {
  if (isDsn(target)) {
    try {
      const { postgres } = await import("@viewportai/hitl/postgres");
      return postgres(target, { readonly: true });
    } catch (cause) {
      throw new ConsoleError(
        "console.not_supported",
        "Reading a HITL Postgres store needs the optional `pg` package next to Console (npm install pg). A SQLite store works without it: { path }.",
        { cause },
      );
    }
  }
  const { sqlite } = await import("@viewportai/hitl/sqlite");
  return sqlite(target, { readonly: true });
}

/** Opened stores per source, so a source is opened once and closed when Console closes. */
export class HitlStores {
  readonly #open = new Map<string, Promise<HitlStore>>();

  /** `target` resolves where a source reads from (its sealed DSN or its path). */
  constructor(private readonly target: (source: SourceRecord) => Promise<string>) {}

  /** The store behind a `hitl_store` source or a receipts source registered with `store`. */
  get(source: SourceRecord): Promise<HitlStore> {
    let store = this.#open.get(source.id);
    if (!store) {
      store = this.target(source).then(openHitlStore);
      store.catch(() => this.#open.delete(source.id));
      this.#open.set(source.id, store);
    }
    return store;
  }

  /** Approvals, newest first, filtered by status and tenant in the store's query (DESIGN 6.1). */
  async approvals(
    source: SourceRecord,
    query: { scope: readonly string[] | null; status?: Approval["status"]; cursor?: string; limit?: number },
  ): Promise<Page<Approval>> {
    const store = await this.get(source);
    try {
      return await store.list({
        ...(query.status ? { status: query.status } : {}),
        ...(query.scope === null ? {} : { tenant: query.scope }),
        limit: Math.min(Math.max(query.limit ?? 50, 1), 500),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      });
    } catch (cause) {
      throw new ConsoleError("console.source_unreachable", "The HITL store could not be read.", { cause });
    }
  }

  async close(): Promise<void> {
    for (const store of this.#open.values()) await (await store.catch(() => undefined))?.close?.();
    this.#open.clear();
  }
}
