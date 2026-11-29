import fs from "node:fs";
import path from "node:path";
import type { Clock } from "../clock.js";
import { assertReplyTarget, type Lookup } from "../daemons/ssrf.js";
import { ConsoleError } from "../errors.js";
import type { IdGenerator } from "../ids.js";
import type { HitlSourceLookup, HitlTarget } from "../inbox/inbox.js";
import { type Database, json, parseJson } from "../store/db.js";
import type { ReviewKey } from "../store/review-key.js";
import type { SecretBox } from "../store/secrets.js";
import { toBase64 } from "../util/base64.js";
import { randomBytes } from "../util/encoding.js";
import { isDsn } from "./hitl-store.js";

export type SourceKind = "evals" | "receipts" | "hitl" | "hitl_store" | "trajectories";
export const SOURCE_KINDS: readonly SourceKind[] = ["evals", "receipts", "hitl", "hitl_store", "trajectories"];

/** What `POST /api/v1/sources` accepts (DESIGN 12). */
export type SourceInput =
  | { kind: "evals"; dir: string; name?: string }
  | { kind: "receipts"; path?: string; store?: string; name?: string; anchor?: string }
  | {
      kind: "hitl";
      name: string;
      reply_url?: string;
      channel?: string;
      protocol?: HitlProtocol;
      /** Let `reply_url` point at a private or shared range (a gate on the LAN or tailnet). Loopback needs nothing. */
      allow_private?: boolean;
    }
  | { kind: "hitl_store"; dsn?: string; path?: string; name?: string }
  | { kind: "trajectories"; dsn?: string; dir?: string; name?: string };

/** A registered source. Secrets never appear here. */
export interface SourceRecord {
  id: string;
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
  created_at: string;
}

/**
 * Shown once when a HITL source is created or its secret rotated. A `console` source (the default) gets the one
 * `VIEWPORT_HITL_CONSOLE_URL` HITL's `consoleChannel()` reads; a `webhook` source (the fallback for HITL's plain
 * `webhook` channel) gets where to POST and the Standard Webhooks secret.
 */
export type HitlCredentials = { console_url: string } | { webhook: { url: string; secret: string } };

/** How a gate talks to Console: HITL's `consoleChannel()` (DESIGN 6.1) or its plain `webhook` channel. */
export type HitlProtocol = "console" | "webhook";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;

/** A DSN without its credentials, for display: `postgres://***@db.internal:5432/hitl`. */
export function redactDsn(dsn: string): string {
  try {
    const url = new URL(dsn);
    if (url.username || url.password) {
      url.username = "***";
      url.password = "";
    }
    url.search = "";
    return url.toString();
  } catch {
    return "postgres://***";
  }
}
const secretContext = (id: string) => `viewport.console/v1 source_secret ${id}`;

/** A path by its real path when it exists, else as resolved. */
function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const inside = (child: string, root: string) => {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Where a source may not point (DESIGN 11 row 1): inside, or a parent of, a directory that holds keys. A symlink
 * planted by an agent (which needs no read access to its target) must never make Console serve its own home, the
 * daemon's home or the viewer's key store.
 */
export function protectedOverlap(real: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const r = realOrResolved(root);
    if (inside(real, r) || inside(r, real)) return r;
  }
  return undefined;
}

/**
 * A source root as given at registration: not a symlink itself (lstat), existing, of the right type, by its real
 * path, and clear of every protected root.
 */
function checkedRoot(given: string, what: string, type: "dir" | "file", protectedRoots: readonly string[]): string {
  const resolved = path.resolve(given);
  let link: fs.Stats;
  try {
    link = fs.lstatSync(resolved);
  } catch {
    throw new ConsoleError("console.invalid_request", `${what} ${given} does not exist.`);
  }
  if (link.isSymbolicLink())
    throw new ConsoleError(
      "console.invalid_request",
      `${what} ${given} is a symbolic link. Register the directory or file itself, not a link to it.`,
      { details: { reason: "source_symlink" } },
    );
  const real = fs.realpathSync(resolved);
  const stat = fs.statSync(real);
  if (type === "dir" ? !stat.isDirectory() : !stat.isFile())
    throw new ConsoleError(
      "console.invalid_request",
      `${what} ${given} is not a ${type === "dir" ? "directory" : "file"}.`,
    );
  const hit = protectedOverlap(real, protectedRoots);
  if (hit)
    throw new ConsoleError(
      "console.invalid_request",
      `${what} ${given} overlaps ${hit}, which holds keys; Console never serves it.`,
      { details: { reason: "source_protected", protected: hit } },
    );
  return real;
}

/** The default name of an evals dir: the project's package name, else the directory name (DESIGN 7.4). */
function defaultEvalsName(dir: string): string {
  let current = dir;
  for (let i = 0; i < 6; i++) {
    const pkg = path.join(current, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        const name = (JSON.parse(fs.readFileSync(pkg, "utf8")) as { name?: string }).name;
        if (name) return name.replace(/^@[^/]+\//, "").slice(0, 64);
      } catch {
        // fall through
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.basename(dir).slice(0, 64);
}

/** Validate a reply URL: http(s), no credentials, ending in the channel's name segment (DESIGN 6.1). */
export function validateReplyUrl(url: string, channel: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConsoleError("console.invalid_request", "reply_url is not a URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new ConsoleError("console.invalid_request", "reply_url must be http or https.");
  if (parsed.username || parsed.password)
    throw new ConsoleError("console.invalid_request", "reply_url must not carry credentials.");
  const last = parsed.pathname.split("/").filter(Boolean).at(-1);
  if (last !== channel)
    throw new ConsoleError(
      "console.invalid_request",
      `reply_url must end in the channel's name segment: for a channel named ${channel} mounted at /hitl, use .../hitl/${channel}.`,
    );
  return parsed.toString();
}

/** One registry for every source kind (DESIGN 3.2 `Sources`). */
export class SourceRegistry implements HitlSourceLookup {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    /** The base URL gates deliver to (`public_url` or the bind address). */
    private readonly baseUrl: () => string,
    /** Console's Ed25519 review key: its public half goes into the console URL. */
    private readonly reviewKey: () => Promise<ReviewKey>,
    /** Name resolution for the reply URL check (tests). */
    private readonly lookup?: Lookup,
    /** Directories no source may overlap: Console's home, the daemon's, the viewer's, the local daemon's deny roots. */
    private readonly protectedRoots: () => readonly string[] = () => [],
  ) {}

  #protected(): readonly string[] {
    return this.protectedRoots();
  }

  /**
   * A file source's root, checked on every read: still not a symlink, still the same real path it was registered at
   * (no component swapped for a link since), and still clear of every protected root. DSN stores have no root.
   */
  root(source: SourceRecord): string {
    const stored =
      source.kind === "evals" || source.kind === "trajectories"
        ? source.config.dir
        : (source.config.path ?? (source.config.sealed_dsn === true ? undefined : source.config.store));
    if (typeof stored !== "string") throw new ConsoleError("console.not_found", "This source has no file root.");
    const refuse = (why: string) =>
      new ConsoleError("console.forbidden", `Source ${source.name}: ${why}. Console does not read it.`, {
        details: { reason: "source_root_changed", source_id: source.id },
      });
    let link: fs.Stats;
    try {
      link = fs.lstatSync(stored);
    } catch {
      throw new ConsoleError("console.source_unreachable", `Source ${source.name}: ${stored} is gone.`);
    }
    if (link.isSymbolicLink()) throw refuse(`${stored} is now a symbolic link`);
    if (realOrResolved(stored) !== stored) throw refuse(`${stored} now resolves elsewhere`);
    const hit = protectedOverlap(stored, this.#protected());
    if (hit) throw refuse(`${stored} overlaps ${hit}, which holds keys`);
    return stored;
  }

  list(kind?: SourceKind): SourceRecord[] {
    const rows = kind
      ? this.db.all<Row>("SELECT * FROM sources WHERE kind = ? ORDER BY created_at, id", kind)
      : this.db.all<Row>("SELECT * FROM sources ORDER BY created_at, id");
    return rows.map(toRecord);
  }

  get(id: string): SourceRecord | undefined {
    const row = this.db.get<Row>("SELECT * FROM sources WHERE id = ?", id);
    return row ? toRecord(row) : undefined;
  }

  require(id: string, kind?: SourceKind | readonly SourceKind[]): SourceRecord {
    const record = this.get(id);
    const kinds = kind === undefined ? undefined : Array.isArray(kind) ? kind : [kind];
    if (!record || (kinds && !kinds.includes(record.kind)))
      throw new ConsoleError("console.not_found", "No such source.");
    return record;
  }

  /**
   * Register a source. Idempotent by `(kind, name)`: adding an existing one returns it (DESIGN 3.7), without
   * credentials, which are shown only once.
   */
  async add(input: SourceInput): Promise<{ source: SourceRecord; created: boolean; credentials?: HitlCredentials }> {
    if (!SOURCE_KINDS.includes(input.kind))
      throw new ConsoleError("console.invalid_request", `kind is one of ${SOURCE_KINDS.join(", ")}.`);
    const validated = this.#validate(input);
    if (typeof validated.config.reply_url === "string")
      await assertReplyTarget(validated.config.reply_url, {
        allowPrivate: validated.config.allow_private === true,
        ...(this.lookup ? { lookup: this.lookup } : {}),
      });
    // A DSN carries a database password: it is kept sealed in the secret column, shown only without credentials.
    const dsn =
      typeof validated.config.dsn === "string"
        ? validated.config.dsn
        : typeof validated.config.store === "string" && isDsn(validated.config.store)
          ? validated.config.store
          : undefined;
    const config = dsn
      ? {
          ...validated.config,
          ...(validated.config.dsn ? { dsn: redactDsn(dsn) } : {}),
          ...(validated.config.store ? { store: redactDsn(dsn) } : {}),
          sealed_dsn: true,
        }
      : validated.config;
    const name =
      input.name !== undefined
        ? validated.name
        : validated.name
            .replace(/^[^A-Za-z0-9]+/, "")
            .replace(/[^A-Za-z0-9._ -]/g, "-")
            .slice(0, 64) || input.kind;
    if (!NAME.test(name))
      throw new ConsoleError("console.invalid_request", "name is 1 to 64 letters, digits, space, . _ -.");
    const existing = this.db.get<Row>("SELECT * FROM sources WHERE kind = ? AND name = ?", input.kind, name);
    if (existing) return { source: toRecord(existing), created: false };
    const id = this.ids.next(input.kind === "hitl" ? "hsrc" : "src");
    let sealed: string | null = null;
    let secret: string | undefined;
    if (input.kind === "hitl") {
      secret = `whsec_${toBase64(randomBytes(24))}`;
      sealed = await this.box.seal(secret, secretContext(id));
    } else if (dsn) sealed = await this.box.seal(dsn, secretContext(id));
    this.db.run(
      "INSERT INTO sources (id, kind, name, config, secret, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      input.kind,
      name,
      json(config),
      sealed,
      new Date(this.clock.now()).toISOString(),
    );
    const source = this.get(id)!;
    return { source, created: true, ...(secret ? { credentials: await this.#credentials(source, secret) } : {}) };
  }

  #validate(input: SourceInput): { name: string; config: Record<string, unknown> } {
    switch (input.kind) {
      case "evals": {
        if (typeof input.dir !== "string") throw new ConsoleError("console.invalid_request", "evals needs dir.");
        const dir = checkedRoot(input.dir, "Results directory", "dir", this.#protected());
        return { name: input.name ?? defaultEvalsName(dir), config: { dir } };
      }
      case "receipts": {
        if (input.store !== undefined) {
          // A HITL SQLite file or Postgres DSN, read through HITL's read-only store (DESIGN 6.1), per-tenant chains (DESIGN 6.1).
          const store = isDsn(input.store)
            ? input.store
            : checkedRoot(input.store, "Receipt store", "file", this.#protected());
          if (input.anchor !== undefined && !/^sha256:[0-9a-f]{64}$/.test(input.anchor))
            throw new ConsoleError("console.invalid_request", "anchor is sha256:<64 hex>.");
          return {
            name: input.name ?? (isDsn(store) ? "hitl" : path.basename(store)),
            config: { store, ...(input.anchor ? { anchor: input.anchor } : {}) },
          };
        }
        if (typeof input.path !== "string") throw new ConsoleError("console.invalid_request", "receipts needs path.");
        const file = checkedRoot(input.path, "Receipts file", "file", this.#protected());
        if (input.anchor !== undefined && !/^sha256:[0-9a-f]{64}$/.test(input.anchor))
          throw new ConsoleError("console.invalid_request", "anchor is sha256:<64 hex>.");
        return {
          name: input.name ?? path.basename(file, ".jsonl"),
          config: { path: file, ...(input.anchor ? { anchor: input.anchor } : {}) },
        };
      }
      case "hitl": {
        if (typeof input.name !== "string") throw new ConsoleError("console.invalid_request", "hitl needs name.");
        const channel = input.channel ?? "console";
        const protocol = input.protocol ?? "console";
        if (protocol !== "console" && protocol !== "webhook")
          throw new ConsoleError("console.invalid_request", "protocol is console or webhook.");
        return {
          name: input.name,
          config: {
            channel,
            protocol,
            ...(input.reply_url ? { reply_url: validateReplyUrl(input.reply_url, channel) } : {}),
            ...(input.allow_private === true ? { allow_private: true } : {}),
          },
        };
      }
      case "hitl_store": {
        const target = input.dsn ?? input.path;
        if (typeof target !== "string")
          throw new ConsoleError("console.invalid_request", "hitl_store needs dsn or path.");
        if (input.dsn !== undefined && !isDsn(input.dsn))
          throw new ConsoleError("console.invalid_request", "dsn is a postgres:// or postgresql:// URL.");
        return {
          name: input.name ?? (input.path ? path.basename(input.path) : "hitl"),
          config: input.dsn
            ? { dsn: input.dsn }
            : { path: checkedRoot(input.path!, "HITL store", "file", this.#protected()) },
        };
      }
      case "trajectories": {
        if (input.dsn !== undefined)
          throw new ConsoleError(
            "console.not_supported",
            'Postgres trajectory stores are not supported in Console v1 (the Postgres store lives outside core). Point Console at a JSONL trajectory store directory instead: { kind: "trajectories", dir }.',
          );
        if (typeof input.dir !== "string")
          throw new ConsoleError("console.invalid_request", "trajectories needs dir or dsn.");
        const dir = checkedRoot(input.dir, "Trajectory directory", "dir", this.#protected());
        return { name: input.name ?? path.basename(dir), config: { dir } };
      }
    }
  }

  async #credentials(source: SourceRecord, secret: string): Promise<HitlCredentials> {
    const base = new URL(this.baseUrl());
    if (source.config.protocol === "webhook")
      return { webhook: { url: new URL(`/hooks/hitl/${source.id}`, base).toString(), secret } };
    // `<scheme>://<source_id>:<delivery_secret>@<host>[/<base>]?k=<Console's review public key>` (DESIGN 6.1).
    const url = new URL(base.toString());
    url.username = encodeURIComponent(source.id);
    url.password = encodeURIComponent(secret);
    url.search = `k=${encodeURIComponent((await this.reviewKey()).publicKeyText)}`;
    return { console_url: url.toString().replace(/\/\?/, "?") };
  }

  remove(id: string): boolean {
    return this.db.run("DELETE FROM sources WHERE id = ?", id).changes > 0;
  }

  /** A new secret for a HITL source; the old one stops working at once. */
  async rotateSecret(id: string): Promise<HitlCredentials> {
    this.require(id, "hitl");
    const secret = `whsec_${toBase64(randomBytes(24))}`;
    this.db.run("UPDATE sources SET secret = ? WHERE id = ?", await this.box.seal(secret, secretContext(id)), id);
    return this.#credentials(this.require(id, "hitl"), secret);
  }

  /** Where a store-backed source reads from: its sealed DSN, else its file path. */
  async storeTarget(source: SourceRecord): Promise<string> {
    if (source.config.sealed_dsn === true) {
      const row = this.db.get<Row>("SELECT * FROM sources WHERE id = ?", source.id);
      return this.box.open(row!.secret!, secretContext(source.id));
    }
    return this.root(source);
  }

  async hitl(sourceId: string): Promise<HitlTarget | undefined> {
    const row = this.db.get<Row>("SELECT * FROM sources WHERE id = ? AND kind = 'hitl'", sourceId);
    if (!row?.secret) return undefined;
    const config = parseJson<{ reply_url?: string; protocol?: HitlProtocol; allow_private?: boolean }>(row.config);
    return {
      id: row.id,
      name: row.name,
      protocol: config.protocol ?? "webhook",
      ...(config.reply_url ? { reply_url: config.reply_url } : {}),
      ...(config.allow_private ? { allow_private: true } : {}),
      secret: await this.box.open(row.secret, secretContext(row.id)),
    };
  }
}

interface Row {
  id: string;
  kind: string;
  name: string;
  config: string;
  secret: string | null;
  created_at: string;
}

const toRecord = (row: Row): SourceRecord => ({
  id: row.id,
  kind: row.kind as SourceKind,
  name: row.name,
  config: parseJson<Record<string, unknown>>(row.config),
  created_at: row.created_at,
});
