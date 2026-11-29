import { ViewportError } from "@viewportai/core";

/**
 * Stable Console error codes (DESIGN 12). Each maps to one HTTP status in the API, so the server, the client and
 * the CLI agree on what a failure means.
 */
export const CONSOLE_ERRORS = {
  "console.invalid_request": 400,
  "console.unauthorized": 401,
  "console.forbidden": 403,
  "console.origin_mismatch": 403,
  "console.host_mismatch": 421,
  "console.not_found": 404,
  "console.conflict": 409,
  "console.digest_mismatch": 409,
  "console.not_answerable": 409,
  "console.payload_too_large": 413,
  "console.unsupported_media_type": 415,
  "console.range_not_satisfiable": 416,
  "console.rate_limited": 429,
  "console.quota_exceeded": 429,
  "console.internal": 500,
  "console.not_supported": 501,
  "console.daemon_offline": 503,
  "console.daemon_error": 502,
  "console.source_unreachable": 502,
  "console.home_invalid": 500,
  "console.home_locked": 500,
  "console.home_unprotected": 409,
  "console.config_invalid": 500,
  "console.pair_link_invalid": 400,
  "console.pair_target_forbidden": 400,
  "console.pair_failed": 502,
  "console.pair_link_used": 410,
  "console.pair_not_confirmed": 409,
  "console.pair_refused": 403,
  "console.pair_unreachable": 504,
  "console.identity_invalid": 500,
  "console.encryption_key_invalid": 500,
} as const;

/** A daemon's own refusal, passed through with its code (`daemon.invalid_request`, ...). */
export type DaemonErrorCode = `daemon.${string}`;
export type ConsoleErrorCode = keyof typeof CONSOLE_ERRORS | DaemonErrorCode;

/**
 * The status a daemon's refusal is served with (DESIGN 12): the daemon answered, so it is the caller's request, not
 * the daemon's reachability, that failed. 502 is only for a daemon that did not answer or answered nonsense.
 */
const DAEMON_STATUS: Record<string, number> = {
  "daemon.invalid_request": 400,
  "daemon.invalid_pair_link": 400,
  "daemon.input_unsupported": 400,
  "daemon.updated_input_unsupported": 400,
  "daemon.crypto_unsupported": 400,
  "daemon.invalid_identity": 400,
  "daemon.forbidden": 403,
  "daemon.peer_unknown": 403,
  "daemon.session_not_found": 404,
  "daemon.approval_not_found": 404,
  "daemon.runner_not_found": 404,
  "daemon.idempotency_conflict": 409,
  "daemon.approval_already_resolved": 409,
  "daemon.approval_action_mismatch": 409,
  "daemon.session_ended": 409,
  "daemon.interrupted_by_restart": 409,
  "daemon.pair_not_confirmed": 409,
  "daemon.pair_offer_invalid": 410,
  "daemon.runner_unavailable": 422,
  "daemon.runner_failed": 422,
  "daemon.capacity": 429,
  "daemon.shutting_down": 503,
  "daemon.store_locked": 503,
  "daemon.store_corrupt": 503,
  "daemon.slow_consumer": 503,
  "daemon.pair_target_unreachable": 504,
};

/** A daemon code's status; an unknown daemon refusal is still the request's problem (422). */
export const daemonStatus = (code: string): number => DAEMON_STATUS[code] ?? 422;

export interface ConsoleErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

/** Every error Console throws or returns. `instanceof ViewportError` holds across packages. */
export class ConsoleError extends ViewportError {
  override readonly name = "ConsoleError";
  declare readonly code: ConsoleErrorCode;

  constructor(code: ConsoleErrorCode, message: string, options: ConsoleErrorOptions = {}) {
    super(code, message, options);
  }

  /** The HTTP status this error is served with. */
  get status(): number {
    return this.code.startsWith("daemon.")
      ? daemonStatus(this.code)
      : CONSOLE_ERRORS[this.code as keyof typeof CONSOLE_ERRORS];
  }

  /** The API error shape: `{ code, message, details? }`. */
  toJSON(): ErrorBody {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

/** The error body every API response and live message uses. */
export interface ErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export const isConsoleError = (error: unknown, code?: ConsoleErrorCode): error is ConsoleError =>
  error instanceof ConsoleError && (code === undefined || error.code === code);

/** A daemon's own refusal (its code passed through): the daemon answered, so nothing it refused happened. */
export const isDaemonRefusal = (error: unknown): error is ConsoleError =>
  error instanceof ConsoleError && error.code.startsWith("daemon.");

/** Coerce anything thrown into a ConsoleError without losing its cause. */
export function toConsoleError(error: unknown): ConsoleError {
  if (error instanceof ConsoleError) return error;
  return new ConsoleError("console.internal", "Something went wrong inside Console.", { cause: error });
}
