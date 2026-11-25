import { ViewportError } from "@viewportai/core";

/**
 * Stable Console error codes (FOUNDATIONS 6). Each maps to one HTTP status in the API, so the server, the client and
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
  "console.not_implemented": 501,
  "console.daemon_offline": 503,
  "console.daemon_error": 502,
  "console.source_unreachable": 502,
  "console.home_invalid": 500,
  "console.home_locked": 500,
  "console.config_invalid": 500,
  "console.pair_link_invalid": 400,
  "console.pair_target_forbidden": 400,
  "console.pair_failed": 502,
  "console.identity_invalid": 500,
  "console.encryption_key_invalid": 500,
} as const;

export type ConsoleErrorCode = keyof typeof CONSOLE_ERRORS;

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
    return CONSOLE_ERRORS[this.code];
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

/** Coerce anything thrown into a ConsoleError without losing its cause. */
export function toConsoleError(error: unknown): ConsoleError {
  if (error instanceof ConsoleError) return error;
  return new ConsoleError("console.internal", "Something went wrong inside Console.", { cause: error });
}
