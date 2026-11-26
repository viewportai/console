import path from "node:path";
import type { Database } from "./db.js";
import { readPrivateFile } from "./home.js";
import type { IdentityVault } from "./identity.js";
import { REVIEW_KEY_CONTEXT } from "./review-key.js";
import type { SecretBox } from "./secrets.js";

/**
 * Secrets at rest (DESIGN 3.3, review M5): every column that holds one, with the context it is sealed under, so
 * Console can re-seal plaintext left from before an encryption key was set, and `doctor` can list what is not
 * sealed. Truthful by construction: `secrets_encrypted` is true only when nothing below is plaintext.
 */
interface Column {
  table: string;
  column: string;
  key: string;
  context: (key: string) => string;
}

const COLUMNS: readonly Column[] = [
  {
    table: "daemons",
    column: "relay_token",
    key: "daemon_id",
    context: (id) => `viewport.console/v1 relay_token ${id}`,
  },
  { table: "sources", column: "secret", key: "id", context: (id) => `viewport.console/v1 source_secret ${id}` },
  { table: "meta", column: "value", key: "key", context: () => REVIEW_KEY_CONTEXT },
];

const plainRows = (db: Database, c: Column) =>
  db.all<{ k: string; v: string }>(
    `SELECT ${c.key} AS k, ${c.column} AS v FROM ${c.table} WHERE ${c.column} LIKE 'plain.%'${c.table === "meta" ? " AND key = 'review_key'" : ""}`,
  );

/** Seal every plaintext secret with the box's key. A no-op without an encryption key. Returns how many. */
export async function resealPlaintext(
  db: Database,
  box: SecretBox,
  home: string | null,
  vault: IdentityVault,
): Promise<number> {
  if (!box.encrypted) return 0;
  const plain = await (await import("./secrets.js")).secretBox(undefined);
  let n = 0;
  for (const c of COLUMNS) {
    for (const row of plainRows(db, c)) {
      const value = await plain.open(row.v, c.context(row.k));
      db.run(
        `UPDATE ${c.table} SET ${c.column} = ? WHERE ${c.key} = ?`,
        await box.seal(value, c.context(row.k)),
        row.k,
      );
      n++;
    }
  }
  if (home && vault.kind === "file" && identityIsPlain(home)) {
    const record = await vault.load();
    if (record) {
      await vault.replace(record);
      n++;
    }
  }
  return n;
}

function identityIsPlain(home: string): boolean {
  const text = readPrivateFile(path.join(home, "identity.json"));
  return text !== undefined && !text.includes("private_key_sealed");
}

/** Every secret stored in plaintext, by where it is. */
export function plaintextSecrets(db: Database, home: string | null, vault: IdentityVault): string[] {
  const out: string[] = [];
  for (const c of COLUMNS) for (const row of plainRows(db, c)) out.push(`${c.table}.${c.column} (${row.k})`);
  if (home && vault.kind === "file" && identityIsPlain(home)) out.push(path.join(home, "identity.json"));
  return out;
}
