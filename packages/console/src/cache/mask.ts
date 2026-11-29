import { randomBytes } from "node:crypto";
import { formatPath } from "@viewportai/core";
import { redactSecrets as hitlRedact } from "@viewportai/hitl";
import type { Database } from "../store/db.js";
import type { SecretBox } from "../store/secrets.js";

/**
 * Approval args, masked the way HITL masks them (DESIGN 6.1; hitl's default redaction, pinned by its conformance
 * vector spec/conformance/redact): only a value that is WHOLLY a credential (a bearer token, a known key prefix, a
 * secret-shaped value under a secret key) becomes `[redacted hmac:<12 hex>]`. Free text, commands and anything around
 * a token stay visible, so masking can never hide what an approval would run. Keyed markers let an approver tell
 * values apart without revealing them.
 */
export function maskArgs(args: unknown, key: string | Uint8Array, options: { inputSchema?: unknown } = {}): unknown {
  return hitlRedact(args, key, options);
}

/** The paths (core's `formatPath`, relative to args: `token`, `headers[0].value`) of values a marker replaced. */
export function hiddenPaths(args: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, at: (string | number)[]) => {
    if (typeof v === "string") {
      if (v.includes("[redacted")) out.push(formatPath(at) || "args");
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walk(v[i], [...at, i]);
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
  };
  walk(args, []);
  return out;
}

/**
 * What an item hides, and who hid it. `changedWithoutMarker`: a redact hook changed the args without leaving a
 * marker, so what is hidden cannot be located; the whole args count as one hidden value.
 */
export function hiddenOf(
  args: unknown,
  by: "gate" | "console",
  changedWithoutMarker = false,
): { hidden: { count: number; paths: string[] }; hidden_by?: "gate" | "console" | "both" } {
  const paths = hiddenPaths(args);
  if (paths.length === 0 && changedWithoutMarker) paths.push("args");
  return paths.length > 0
    ? { hidden: { count: paths.length, paths }, hidden_by: by }
    : { hidden: { count: 0, paths: [] } };
}

const MASK_CONTEXT = "viewport.console/v1 mask_key";

/** Console's key for approval markers: 32 random bytes, made once per home, sealed when an encryption key is set. */
export async function loadOrCreateMaskKey(db: Database, box: SecretBox): Promise<string> {
  const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'mask_key'");
  if (row) return box.open(row.value, MASK_CONTEXT);
  const key = randomBytes(32).toString("hex");
  db.run("INSERT INTO meta (key, value) VALUES ('mask_key', ?)", await box.seal(key, MASK_CONTEXT));
  return key;
}
