import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { ConsoleError } from "../errors.js";
import { MIGRATIONS } from "./migrations.js";

export type SqlValue = SQLInputValue;
export type Row = Record<string, unknown>;

/**
 * Console's one SQLite database (`node:sqlite`, Node >= 22.13): WAL, foreign keys, a statement cache and
 * synchronous transactions. Console is the only writer (the home lock guarantees it), so a synchronous connection
 * gives every write a total order without extra locking.
 */
export class Database {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #depth = 0;
  /** Tracked here: `DatabaseSync.isOpen` arrived after Node 22.13, where reading it gives undefined. */
  #closed = false;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Open (or create) the database at `path`, or in memory with `":memory:"`, and run every pending migration. */
  static open(path: string): Database {
    let raw: DatabaseSync;
    try {
      raw = new DatabaseSync(path);
    } catch (cause) {
      throw new ConsoleError("console.home_invalid", `Could not open the database at ${path}.`, { cause });
    }
    const db = new Database(raw);
    // busy_timeout first: switching to WAL and migrating both take locks another connection (the server, a CLI
    // call) may briefly hold; without it they fail at once with SQLITE_BUSY (errcode 5).
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL");
    db.migrate();
    return db;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  run(sql: string, ...params: SqlValue[]): { changes: number } {
    const result = this.#prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  get<T = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.#prepare(sql).all(...params) as T[];
  }

  /** Run `fn` in one transaction (nested calls join the outer one). Rolls back on throw. */
  tx<T>(fn: () => T): T {
    if (this.#depth > 0) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#depth++;
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#depth--;
    }
  }

  get version(): number {
    return this.get<{ v: number }>("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations")?.v ?? 0;
  }

  migrate(): void {
    this.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const current = this.version;
    for (const [index, sql] of MIGRATIONS.entries()) {
      const version = index + 1;
      if (version <= current) continue;
      this.tx(() => {
        this.exec(sql);
        this.run(
          "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          version,
          new Date().toISOString(),
        );
      });
    }
  }

  close(): void {
    this.#statements.clear();
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}

/** How long a statement waits for another connection's lock before failing. */
export const BUSY_TIMEOUT_MS = 5000;

/** JSON column helpers. */
export const json = (value: unknown): string => JSON.stringify(value);
export const parseJson = <T>(text: unknown): T => JSON.parse(String(text)) as T;
export const parseJsonOr = <T>(text: unknown, fallback: T): T => (text == null ? fallback : parseJson<T>(text));
