import { createHash } from "node:crypto";
import * as z from "zod/v4";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { AuthkeyApi, MessageSubmission } from "../../services/authkey.service.js";
import { AppError } from "../../utils/errors.js";
import type { Logger } from "../../utils/logger.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * Shared pieces of every message-sending tool.
 *
 * Duplicate guard: models sometimes retry a tool call (timeouts, re-planning), and every
 * send is charged. An identical send to the same account within DUPLICATE_WINDOW_MS is
 * refused unless the caller passes confirm_duplicate: true. Entries are keyed per
 * account object, so one customer's sends never block another's. In-memory only:
 * after a restart, or across several server instances, the window starts again.
 */

export const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
const MAX_ENTRIES_PER_ACCOUNT = 1000;

interface Entry {
  at: number;
  logId?: string;
}

const recent = new WeakMap<AuthkeyApi, Map<string, Entry>>();

export const ConfirmDuplicate = z
  .boolean()
  .default(false)
  .describe(
    "Set true ONLY if the user explicitly wants to send the same message to the same recipient again " +
      "within 2 minutes. Otherwise leave it unset: identical repeats are blocked to prevent double charges.",
  );

/** Output common to all send tools. */
export const SendOutput = z.object({
  status: z
    .literal("submitted")
    .describe("Authkey accepted the request. This is NOT delivery confirmation."),
  log_id: z.string().optional().describe("Authkey log ID, when Authkey returned one"),
  channel: z.string(),
  recipient: z.string().describe("Masked recipient"),
  message: z.string().describe("Message returned by Authkey"),
  template: z.string().optional().describe("Name and ID of the template that was sent"),
  preview: z
    .string()
    .optional()
    .describe("Template text with the values filled in, as worked out by this server. Authkey's final text may differ slightly."),
});

export function fingerprint(tool: string, payload: unknown): string {
  return createHash("sha256").update(tool).update("\0").update(JSON.stringify(payload)).digest("hex");
}

/** Returns the earlier send when this exact send happened within the window. */
export function findDuplicate(account: AuthkeyApi, key: string, now = Date.now()): Entry | undefined {
  const map = recent.get(account);
  if (!map) return undefined;
  for (const [k, entry] of map) if (now - entry.at > DUPLICATE_WINDOW_MS) map.delete(k);
  return map.get(key);
}

/**
 * Records a send BEFORE calling Authkey, so two identical calls arriving together cannot
 * both go through. Call completeSend after success, or releaseSend if Authkey refused it.
 */
export function reserveSend(account: AuthkeyApi, key: string, now = Date.now()): void {
  let map = recent.get(account);
  if (!map) recent.set(account, (map = new Map()));
  if (map.size >= MAX_ENTRIES_PER_ACCOUNT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { at: now });
}

export function completeSend(account: AuthkeyApi, key: string, result: MessageSubmission): void {
  const entry = recent.get(account)?.get(key);
  if (entry && result.logId) entry.logId = result.logId;
}

/**
 * Forget a reserved send, but only when Authkey clearly did not take it. If the outcome
 * is unknown (timeout, unrecognised response) the reservation stays, so a blind retry
 * is still blocked.
 */
export function releaseSend(account: AuthkeyApi, key: string): void {
  recent.get(account)?.delete(key);
}

export function duplicateMessage(entry: Entry, now = Date.now()): string {
  const seconds = Math.max(1, Math.round((now - entry.at) / 1000));
  return (
    `This exact message was already submitted to the same recipient ${seconds}s ago` +
    (entry.logId ? ` (log_id ${entry.logId})` : "") +
    ". Not sent again, to avoid a double charge. If the user really wants a second copy, call again with confirm_duplicate: true."
  );
}

const CHANNEL_LABEL: Record<string, string> = { sms: "SMS", whatsapp: "WhatsApp", email: "Email", voice: "Voice", rcs: "RCS" };

export function submittedText(channel: string, recipient: string, result: MessageSubmission): string {
  return (
    `${CHANNEL_LABEL[channel] ?? channel} message submitted to Authkey for ${recipient}` +
    (result.logId ? ` (log_id ${result.logId})` : "") +
    `. Authkey said: "${result.message}". Submitted means accepted for sending, not delivered.`
  );
}

export interface GuardedSend {
  tool: string;
  channel: string;
  /** Masked recipient for logs and output. */
  recipient: string;
  confirmDuplicate: boolean;
  /** Everything that makes this send unique (recipient, template, content). */
  fingerprintPayload: unknown;
  /** Safe log fields: no message text or variable values. */
  logFields?: Record<string, unknown>;
  send: () => Promise<MessageSubmission>;
  /** Template that was checked before sending, e.g. 'order_update (1002)'. */
  template?: string;
  /** Template text with the values filled in. */
  preview?: string;
}

/** Runs one send with duplicate protection and the standard result shape. */
export async function runGuardedSend(
  deps: { authkey: AuthkeyApi; logger: Logger },
  s: GuardedSend,
): Promise<CallToolResult> {
  const key = fingerprint(s.tool, s.fingerprintPayload);
  if (!s.confirmDuplicate) {
    const previous = findDuplicate(deps.authkey, key);
    if (previous) {
      deps.logger.warn("duplicate_send_blocked", { tool: s.tool, channel: s.channel, recipient: s.recipient });
      return { isError: true, content: [{ type: "text", text: duplicateMessage(previous) }] };
    }
  }

  reserveSend(deps.authkey, key);
  try {
    const result = await s.send();
    completeSend(deps.authkey, key, result);
    deps.logger.info("message_submitted", {
      tool: s.tool,
      channel: s.channel,
      recipient: s.recipient,
      logId: result.logId,
      ...s.logFields,
    });
    const data: Record<string, unknown> = {
      status: "submitted",
      channel: s.channel,
      recipient: s.recipient,
      message: result.message,
    };
    if (result.logId) data.log_id = result.logId;
    if (s.template) data.template = s.template;
    if (s.preview) data.preview = s.preview;
    let text = submittedText(s.channel, s.recipient, result);
    if (s.template) text += `\nTemplate: ${s.template}.`;
    if (s.preview) text += `\nMessage (filled in by this server): ${s.preview}`;
    return toolSuccess(text, data);
  } catch (error) {
    if (isDefiniteRejection(error)) releaseSend(deps.authkey, key);
    return toolError(s.tool, error, deps.logger);
  }
}

/** Authkey answered and refused: nothing was sent, so a retry is safe. */
function isDefiniteRejection(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code === "UNAUTHORIZED" || error.code === "VALIDATION_ERROR") return true;
  return error.code === "UPSTREAM_ERROR" && error.publicMessage.startsWith("Authkey did not accept");
}
