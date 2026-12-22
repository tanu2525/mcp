/**
 * Application error types and the single place that turns an error into
 * something safe to show an AI client. Internal details (stack traces,
 * upstream payloads, credentials) never leave the server.
 */

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "UPSTREAM_TIMEOUT"
  | "INTERNAL_ERROR";

export class AppError extends Error {
  readonly code: ErrorCode;
  /** Message that is safe to return to the client. */
  readonly publicMessage: string;

  constructor(code: ErrorCode, publicMessage: string, options: { cause?: unknown; internalMessage?: string } = {}) {
    super(options.internalMessage ?? publicMessage, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.publicMessage = publicMessage;
  }
}

export interface ToolErrorPayload {
  code: ErrorCode;
  message: string;
}

/** Map any thrown value to a client-safe payload. Unknown errors become a generic message. */
export function toPublicError(error: unknown): ToolErrorPayload {
  if (error instanceof AppError) {
    return { code: error.code, message: error.publicMessage };
  }
  return { code: "INTERNAL_ERROR", message: "An unexpected error occurred. Please try again later." };
}
