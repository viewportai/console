import type { PairedDaemon, PairedDaemonStore } from "@viewportai/daemon/client";
import type { PeerRole } from "@viewportai/daemon/protocol";
import { type Database, json, parseJson } from "../store/db.js";
import type { SecretBox } from "../store/secrets.js";
import type { DaemonTarget } from "./transport.js";

/** One paired daemon as Console stores it (DESIGN 3.3 `daemons`). The relay token stays sealed at rest. */
export interface DaemonRecord {
  daemon_id: string;
  public_key_b64: string;
  /** Console's own peer id on that daemon. */
  peer_id: string;
  /** The daemon's name from the handshake: an untrusted label. */
  name: string | null;
  /** A name an admin set in Console, shown instead of `name`. */
  label: string | null;
  role: PeerRole;
  relay_url: string | null;
  direct_url: string | null;
  last_target: "direct" | "relay" | null;
  paired_at: string;
  last_seen_at: string | null;
  protocol: string | null;
  version: string | null;
  child_isolation: "home" | "none" | null;
  /** Send `actor` (the person behind an answer) to this daemon (DESIGN 6.1, W1). Off by default. */
  send_actor: boolean;
}

interface Row {
  daemon_id: string;
  public_key_b64: string;
  peer_id: string;
  name: string | null;
  label: string | null;
  role: string;
  relay_url: string | null;
  relay_token: string | null;
  direct_url: string | null;
  last_target: string | null;
  paired_at: string;
  last_seen_at: string | null;
  protocol: string | null;
  version: string | null;
  child_isolation: string | null;
  send_actor: number;
}

const toRecord = (row: Row): DaemonRecord => ({
  daemon_id: row.daemon_id,
  public_key_b64: row.public_key_b64,
  peer_id: row.peer_id,
  name: row.name,
  label: row.label,
  role: row.role as PeerRole,
  relay_url: row.relay_url,
  direct_url: row.direct_url,
  last_target: row.last_target as DaemonRecord["last_target"],
  paired_at: row.paired_at,
  last_seen_at: row.last_seen_at,
  protocol: row.protocol,
  version: row.version,
  child_isolation: row.child_isolation as DaemonRecord["child_isolation"],
  send_actor: row.send_actor === 1,
});

const tokenContext = (daemonId: string) => `viewport.console/v1 relay_token ${daemonId}`;

/** The `daemons` table, plus the daemon client's `PairedDaemonStore` (C1) over the same rows. */
export class DaemonRegistry {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly now: () => string,
  ) {}

  list(): DaemonRecord[] {
    return this.db.all<Row>("SELECT * FROM daemons ORDER BY paired_at, daemon_id").map(toRecord);
  }

  get(daemonId: string): DaemonRecord | undefined {
    const row = this.db.get<Row>("SELECT * FROM daemons WHERE daemon_id = ?", daemonId);
    return row ? toRecord(row) : undefined;
  }

  /** Insert or update a pairing. A known daemon keeps its label and actor setting. */
  async upsert(record: {
    daemon_id: string;
    public_key_b64: string;
    peer_id: string;
    name?: string | null;
    role: PeerRole;
    relay_url?: string | null;
    relay_token?: string | null;
    direct_url?: string | null;
  }): Promise<DaemonRecord> {
    const token = record.relay_token ? await this.box.seal(record.relay_token, tokenContext(record.daemon_id)) : null;
    this.db.run(
      `INSERT INTO daemons (daemon_id, public_key_b64, peer_id, name, role, relay_url, relay_token, direct_url, paired_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (daemon_id) DO UPDATE SET public_key_b64 = excluded.public_key_b64, peer_id = excluded.peer_id,
         name = excluded.name, role = excluded.role, relay_url = excluded.relay_url,
         relay_token = excluded.relay_token, direct_url = excluded.direct_url, paired_at = excluded.paired_at`,
      record.daemon_id,
      record.public_key_b64,
      record.peer_id,
      record.name ?? null,
      record.role,
      record.relay_url ?? null,
      token,
      record.direct_url ?? null,
      this.now(),
    );
    return this.get(record.daemon_id)!;
  }

  update(
    daemonId: string,
    patch: Partial<
      Pick<
        DaemonRecord,
        | "label"
        | "last_target"
        | "last_seen_at"
        | "protocol"
        | "version"
        | "child_isolation"
        | "send_actor"
        | "name"
        | "direct_url"
      >
    >,
  ): DaemonRecord | undefined {
    const current = this.get(daemonId);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.db.run(
      `UPDATE daemons SET label = ?, last_target = ?, last_seen_at = ?, protocol = ?, version = ?, child_isolation = ?,
         send_actor = ?, name = ?, direct_url = ? WHERE daemon_id = ?`,
      next.label,
      next.last_target,
      next.last_seen_at,
      next.protocol,
      next.version,
      next.child_isolation,
      next.send_actor ? 1 : 0,
      next.name,
      next.direct_url,
      daemonId,
    );
    return next;
  }

  /** Remove the record and its relay token. */
  remove(daemonId: string): boolean {
    return this.db.run("DELETE FROM daemons WHERE daemon_id = ?", daemonId).changes > 0;
  }

  async relayToken(daemonId: string): Promise<string | undefined> {
    const row = this.db.get<{ relay_token: string | null }>(
      "SELECT relay_token FROM daemons WHERE daemon_id = ?",
      daemonId,
    );
    return row?.relay_token ? this.box.open(row.relay_token, tokenContext(daemonId)) : undefined;
  }

  async target(daemonId: string): Promise<DaemonTarget | undefined> {
    const record = this.get(daemonId);
    if (!record) return undefined;
    const token = await this.relayToken(daemonId);
    return {
      daemonId: record.daemon_id,
      publicKeyB64: record.public_key_b64,
      ...(record.direct_url ? { directUrl: record.direct_url } : {}),
      ...(record.relay_url ? { relayUrl: record.relay_url } : {}),
      ...(token ? { relayToken: token } : {}),
      ...(record.last_target ? { prefer: record.last_target } : {}),
    };
  }

  /** Ambiguous pairing outcomes waiting for a session-mode check (DESIGN 4.2), kept across restarts. */
  addPending(daemonId: string, publicKeyB64: string, targets: { direct?: string; relay?: string }): void {
    this.db.run(
      "INSERT OR REPLACE INTO pending_pairings (daemon_id, public_key_b64, targets, created_at) VALUES (?, ?, ?, ?)",
      daemonId,
      publicKeyB64,
      json(targets),
      this.now(),
    );
  }

  removePending(daemonId: string): void {
    this.db.run("DELETE FROM pending_pairings WHERE daemon_id = ?", daemonId);
  }

  pending(): { daemon_id: string; public_key_b64: string; targets: { direct?: string; relay?: string } }[] {
    return this.db
      .all<{ daemon_id: string; public_key_b64: string; targets: string }>("SELECT * FROM pending_pairings")
      .map((r) => ({ ...r, targets: parseJson(r.targets) }));
  }

  /** The daemon client's `PairedDaemonStore` (C1) over this table. `peer_id` is filled in by Console after pairing. */
  pairedDaemonStore(peerId: () => string): PairedDaemonStore {
    const toPaired = async (record: DaemonRecord): Promise<PairedDaemon> => {
      const token = await this.relayToken(record.daemon_id);
      return {
        daemon_id: record.daemon_id,
        public_key_b64: record.public_key_b64,
        role: record.role,
        ...(record.name ? { name: record.name } : {}),
        ...(record.direct_url ? { direct_url: record.direct_url } : {}),
        ...(record.relay_url ? { relay_url: record.relay_url } : {}),
        ...(token ? { relay_token: token } : {}),
      };
    };
    return {
      get: async (daemonId) => {
        const record = this.get(daemonId);
        return record ? toPaired(record) : undefined;
      },
      set: async (paired) => {
        await this.upsert({
          daemon_id: paired.daemon_id,
          public_key_b64: paired.public_key_b64,
          peer_id: this.get(paired.daemon_id)?.peer_id ?? peerId(),
          name: paired.name ?? null,
          role: paired.role,
          relay_url: paired.relay_url ?? null,
          relay_token: paired.relay_token ?? null,
          direct_url: paired.direct_url ?? null,
        });
      },
      list: async () => Promise.all(this.list().map(toPaired)),
      delete: async (daemonId) => {
        this.remove(daemonId);
      },
    };
  }
}
