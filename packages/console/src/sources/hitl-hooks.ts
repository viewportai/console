import { ed25519WebhookHeaders, statusRequestPayload, verifyStandardWebhook } from "@viewportai/hitl/crypto";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { HitlApprovalRequest, HitlTarget, Inbox } from "../inbox/inbox.js";
import type { Database } from "../store/db.js";
import type { ReviewKey } from "../store/review-key.js";
import type { SourceRegistry } from "./registry.js";

/** The gate's own `webhooks()` limit (DESIGN 6.1). */
export const MAX_HOOK_BODY_BYTES = 1_000_000;
const DEDUPE_MS = 24 * 3_600_000;

/** HITL's `ApprovalRequest` (hitl `channel/types.ts`), validated; unknown fields ignored; `links` never kept. */
const ApprovalRequestSchema = z.object({
  approval_id: z.string().min(1).max(128),
  tool: z.string().min(1).max(256),
  args: z.unknown(),
  args_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  risk: z.number().min(0).max(100).default(0),
  rules: z.array(z.string()).default([]),
  reason: z.string().max(4000).default(""),
  requester: z.string().max(256).nullable().default(null),
  // The same tenant rule as everywhere else (wire 3.3): never "", which would collide with the default chain.
  tenant: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .nullable()
    .default(null),
  expires_at: z.iso.datetime({ offset: true }),
  approver: z.string().min(1).max(256),
  to: z.string().nullable().default(null),
  edits: z.boolean().default(false),
  // The answers this approver may give (hitl `ApprovalRequest.answers`); Console offers only these.
  answers: z
    .array(z.enum(["approve", "deny"]))
    .min(1)
    .default(["approve", "deny"]),
  redacted: z.boolean().optional(),
  call_id: z.string().max(256).optional(),
});

const DecidedSchema = z.object({
  approval_id: z.string().min(1).max(128),
  status: z.string(),
  decided_by: z.string().nullable().default(null),
  decided_at: z.string().nullable().default(null),
  message: z.string().nullable().optional(),
});

const Envelope = z.object({ type: z.string(), data: z.unknown() });

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-store" },
  });

/**
 * Inbound HITL deliveries (DESIGN 6.1, 11 row 9): signature over the raw body (Standard Webhooks, 5 minute window,
 * constant-time compare, HITL's own verifier), message id dedupe for 24 h, a per-source rate limit and a
 * 1,000,000 byte cap. An unknown source id is 404 after the same verification work, so ids cannot be probed by
 * timing.
 */
export class HitlHooks {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #dummySecret = `whsec_${Buffer.alloc(24, 1).toString("base64")}`;

  constructor(
    private readonly db: Database,
    private readonly sources: SourceRegistry,
    private readonly inbox: Inbox,
    private readonly clock: Clock,
    private readonly reviewKey: () => Promise<ReviewKey>,
    private readonly rate = { perSecond: 20, burst: 200 },
  ) {}

  #allow(sourceId: string): boolean {
    const now = this.clock.now();
    const bucket = this.#buckets.get(sourceId) ?? { tokens: this.rate.burst, at: now };
    bucket.tokens = Math.min(this.rate.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.rate.perSecond);
    bucket.at = now;
    this.#buckets.set(sourceId, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  async #read(request: Request): Promise<string | Response> {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_HOOK_BODY_BYTES) return json(413, { code: "console.payload_too_large" });
    const reader = request.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_HOOK_BODY_BYTES) {
        await reader.cancel();
        return json(413, { code: "console.payload_too_large" });
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async #verify(source: HitlTarget | undefined, headers: Headers, body: string) {
    return verifyStandardWebhook(source?.secret ?? this.#dummySecret, headers, body, this.clock.now());
  }

  /** `POST /hooks/hitl/:source_id`. */
  async receive(sourceId: string, request: Request): Promise<Response> {
    const body = await this.#read(request);
    if (body instanceof Response) return body;
    const source = await this.sources.hitl(sourceId);
    const check = await this.#verify(source, request.headers, body);
    if (!source) return json(404, { code: "console.not_found" });
    if (!check.ok) return json(401, { code: "console.unauthorized", reason: check.code });
    if (!this.#allow(sourceId)) return json(429, { code: "console.rate_limited" });
    const messageId = request.headers.get("webhook-id") ?? "";
    const now = this.clock.now();
    this.db.run("DELETE FROM webhook_ids WHERE received_at < ?", now - DEDUPE_MS);
    const fresh =
      this.db.run(
        "INSERT OR IGNORE INTO webhook_ids (source_id, message_id, received_at) VALUES (?, ?, ?)",
        sourceId,
        messageId,
        now,
      ).changes > 0;
    if (!fresh) return json(200, { ok: true, duplicate: true });
    let envelope: z.infer<typeof Envelope>;
    try {
      envelope = Envelope.parse(JSON.parse(body));
    } catch {
      return json(400, { code: "console.invalid_request", message: "Expected { type, data }." });
    }
    if (envelope.type === "approval.requested") {
      const parsed = ApprovalRequestSchema.safeParse(envelope.data);
      if (!parsed.success) return json(400, { code: "console.invalid_request", message: "Not an approval request." });
      // Signed approve and deny links are bearer credentials: never stored, never rendered (DESIGN 6.1, 11 row 10).
      const { to: _to, ...request_ } = parsed.data;
      const item = this.inbox.upsertHitl(source, { ...request_, to: null } as HitlApprovalRequest);
      return json(200, { ok: true, key: item.key });
    }
    if (envelope.type === "approval.decided") {
      const parsed = DecidedSchema.safeParse(envelope.data);
      if (!parsed.success) return json(400, { code: "console.invalid_request", message: "Not a decision." });
      this.inbox.decideHitl(sourceId, parsed.data);
      return json(200, { ok: true });
    }
    return json(200, { ok: true, ignored: envelope.type });
  }

  /**
   * `GET /hooks/hitl/:source_id/approvals/:approval_id`: the gate pulls what Console holds (DESIGN 6.1). On the console
   * channel the request is HMAC-signed over `GET approvals/<id>` and the answer is Ed25519-signed by Console, with
   * the reviews Console holds (so a review POST the gate never received still counts). The plain webhook path
   * answers each item's status, HMAC-checked over an empty body.
   */
  async status(sourceId: string, approvalId: string, request: Request): Promise<Response> {
    const source = await this.sources.hitl(sourceId);
    // Both protocols sign `GET approvals/<id>`, so a captured request cannot be replayed for another approval.
    const payload = statusRequestPayload(approvalId);
    const check = await this.#verify(source, request.headers, payload);
    if (!source) return json(404, { code: "console.not_found" });
    if (!check.ok) return json(401, { code: "console.unauthorized", reason: check.code });
    const items = this.inbox.hitlStatus(sourceId, approvalId);
    if (items.length === 0) return json(404, { code: "console.not_found" });
    if (source.protocol === "console") {
      const body = JSON.stringify({
        type: "approval.status",
        timestamp: new Date(this.clock.now()).toISOString(),
        data: { approval_id: approvalId, reviews: this.inbox.heldReviews(sourceId, approvalId) },
      });
      const headers = await ed25519WebhookHeaders(
        (await this.reviewKey()).privateKey,
        `msg_status_${approvalId}_${this.clock.now()}`,
        Math.floor(this.clock.now() / 1000),
        body,
      );
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
      });
    }
    return json(200, {
      approval_id: approvalId,
      items: items.map((i) => ({ approver: i.approver, status: i.status, decision: i.decision ?? null })),
    });
  }
}
