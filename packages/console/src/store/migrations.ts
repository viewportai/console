/**
 * Schema migrations, applied in order and never edited once released (add a new entry instead). DESIGN 3.3 lists
 * what each table holds and how long.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE daemons (
    daemon_id TEXT PRIMARY KEY,
    public_key_b64 TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    name TEXT,
    label TEXT,
    role TEXT NOT NULL,
    relay_url TEXT,
    relay_token TEXT,
    direct_url TEXT,
    last_target TEXT,
    paired_at TEXT NOT NULL,
    last_seen_at TEXT,
    protocol TEXT,
    version TEXT,
    child_isolation TEXT,
    send_actor INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE sessions (
    daemon_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    info TEXT NOT NULL,
    last_seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    tenant TEXT,
    created_at TEXT NOT NULL,
    ended_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (daemon_id, session_id)
  );
  CREATE INDEX sessions_by_created ON sessions (created_at DESC, session_id DESC);
  CREATE INDEX sessions_by_tenant ON sessions (tenant, created_at DESC);

  CREATE TABLE events (
    daemon_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (daemon_id, session_id, seq)
  ) WITHOUT ROWID;

  CREATE TABLE event_cursors (
    daemon_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    present TEXT NOT NULL,
    compacted TEXT NOT NULL,
    latest_seq INTEGER NOT NULL DEFAULT 0,
    output_bytes INTEGER NOT NULL DEFAULT 0,
    output_capped INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (daemon_id, session_id)
  );

  CREATE TABLE inbox (
    key TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    approver TEXT,
    status TEXT NOT NULL,
    tenant TEXT,
    expires_at TEXT NOT NULL,
    item TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX inbox_by_source ON inbox (source_id, status, expires_at);
  CREATE INDEX inbox_by_approval ON inbox (source_id, approval_id);

  CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    item_key TEXT NOT NULL,
    principal TEXT NOT NULL,
    digest TEXT NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    last_error TEXT,
    result TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (item_key, principal, digest)
  );
  CREATE INDEX outbox_due ON outbox (state, next_at);

  CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    secret TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (kind, name)
  );

  CREATE TABLE receipts (
    chain TEXT NOT NULL,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    op_id TEXT UNIQUE,
    kind TEXT NOT NULL,
    approval_id TEXT,
    tenant TEXT,
    by TEXT,
    at TEXT NOT NULL,
    entry_digest TEXT NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (chain, seq)
  );
  CREATE INDEX receipts_by_approval ON receipts (approval_id);
  CREATE INDEX receipts_by_at ON receipts (at, id);

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    tenants TEXT,
    origin TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE tokens (
    name TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    tenants TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE auth_sessions (
    hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  );

  CREATE TABLE sign_in_tokens (
    hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE webhook_ids (
    source_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (source_id, message_id)
  );

  CREATE TABLE request_ids (
    principal TEXT NOT NULL,
    request_id TEXT NOT NULL,
    result TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (principal, request_id)
  );

  CREATE TABLE pending_pairings (
    daemon_id TEXT PRIMARY KEY,
    public_key_b64 TEXT NOT NULL,
    targets TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 2: retention by Console's own clock (when Console first saw a session ended), and tombstones so a pruned ended
  // session is not taken back from the next sessions.list (DESIGN 3.3).
  `
  ALTER TABLE sessions ADD COLUMN ended_seen_at TEXT;
  UPDATE sessions SET ended_seen_at = updated_at WHERE ended_at IS NOT NULL;
  CREATE TABLE pruned_sessions (
    daemon_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    pruned_at TEXT NOT NULL,
    PRIMARY KEY (daemon_id, session_id)
  );
  `,
  // 3: sign-in links and sessions that carry fewer scopes than the user's role (the CLI token's links in a home the
  // local daemon does not hide, DESIGN 11 row 1). NULL: the role's scopes.
  `
  ALTER TABLE sign_in_tokens ADD COLUMN scopes TEXT;
  ALTER TABLE auth_sessions ADD COLUMN scopes TEXT;
  `,
];
