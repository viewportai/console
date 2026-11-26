/** JSON helpers: tokenized pretty-printing for the args view, a line diff for edits, canonical JSON for receipts. */

export type JsonToken =
  | { t: "k"; v: string }
  | { t: "s"; v: string }
  | { t: "n"; v: string }
  | { t: "b"; v: string }
  | { t: "p"; v: string }
  | { t: "ws"; v: string };

export type JsonLine = JsonToken[];

/**
 * Pretty-print a value into lines of tokens (2-space indent, like `JSON.stringify(v, null, 2)`). String tokens hold
 * the raw string (quotes and escapes are added by the renderer), so hidden characters inside stay detectable.
 */
export function jsonLines(value: unknown): JsonLine[] {
  const lines: JsonLine[] = [];
  let line: JsonLine = [];
  const newline = (depth: number) => {
    lines.push(line);
    line = depth > 0 ? [{ t: "ws", v: "  ".repeat(depth) }] : [];
  };
  const walk = (v: unknown, depth: number): void => {
    if (v === null) line.push({ t: "b", v: "null" });
    else if (typeof v === "string") line.push({ t: "s", v });
    else if (typeof v === "number") line.push({ t: "n", v: Number.isFinite(v) ? String(v) : "null" });
    else if (typeof v === "boolean") line.push({ t: "b", v: String(v) });
    else if (Array.isArray(v)) {
      if (v.length === 0) {
        line.push({ t: "p", v: "[]" });
        return;
      }
      line.push({ t: "p", v: "[" });
      v.forEach((item, i) => {
        newline(depth + 1);
        walk(item === undefined ? null : item, depth + 1);
        if (i < v.length - 1) line.push({ t: "p", v: "," });
      });
      newline(depth);
      line.push({ t: "p", v: "]" });
    } else if (typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
      if (entries.length === 0) {
        line.push({ t: "p", v: "{}" });
        return;
      }
      line.push({ t: "p", v: "{" });
      entries.forEach(([key, item], i) => {
        newline(depth + 1);
        line.push({ t: "k", v: key });
        line.push({ t: "p", v: ": " });
        walk(item, depth + 1);
        if (i < entries.length - 1) line.push({ t: "p", v: "," });
      });
      newline(depth);
      line.push({ t: "p", v: "}" });
    } else line.push({ t: "b", v: "null" });
  };
  walk(value, 0);
  lines.push(line);
  return lines;
}

/** `JSON.stringify` of a string, without escaping what `segments` will label anyway. */
export function quote(s: string): string {
  return JSON.stringify(s);
}

export const pretty = (value: unknown): string => JSON.stringify(value, null, 2) ?? "null";

/** Canonical JSON (JCS-style: sorted keys, no whitespace), as receipts are hashed (DESIGN 8.2 entry detail). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export type DiffLine = { op: "same" | "add" | "del"; text: string };

/** A line diff (LCS) of two texts, for "the edited args are shown as a diff before sending" (DESIGN 6.3). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  // Fallback for very large inputs: whole-block replace keeps it honest without an O(n*m) table.
  if (n * m > 4_000_000)
    return [...a.map((text) => ({ op: "del" as const, text })), ...b.map((text) => ({ op: "add" as const, text }))];
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: "del", text: a[i++]! });
    else out.push({ op: "add", text: b[j++]! });
  }
  while (i < n) out.push({ op: "del", text: a[i++]! });
  while (j < m) out.push({ op: "add", text: b[j++]! });
  return out;
}

/** Parse edited JSON, with the error position in plain words. */
export function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Not valid JSON." };
  }
}

/** Byte length of a value's JSON (for truncation chips and size labels). */
export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}
