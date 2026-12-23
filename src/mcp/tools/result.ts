import type { CallToolResult } from "@modelcontextprotocol/server";
import { AppError, toPublicError } from "../../utils/errors.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Shared result helpers so every tool reports success and failure the same way.
 *
 * Failures are returned as tool results with isError: true (not thrown), so the
 * model sees a short, safe explanation it can relay to the user. Internal details
 * are logged server-side only.
 */

export function toolSuccess<T extends Record<string, unknown>>(text: string, data: T) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: data,
  };
}

export function toolError(tool: string, error: unknown, logger: Logger): CallToolResult {
  const pub = toPublicError(error);
  const fields = { tool, code: pub.code, error };
  if (error instanceof AppError && error.code !== "INTERNAL_ERROR") logger.warn("tool_failed", fields);
  else logger.error("tool_failed", fields);
  return {
    isError: true,
    content: [{ type: "text", text: `${pub.message} (code: ${pub.code})` }],
  };
}
