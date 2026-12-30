import { createHash } from "node:crypto";
import * as z from "zod/v4";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { AuthkeyApi, MessageSubmission } from "../../services/authkey.service.js";
import { sha256 } from "../../auth/crypto.js";
import { MemorySharedState, type Reservation, type SharedState } from "../../auth/shared-state.js";
import { AppError } from "../../utils/errors.js";
import type { Logger } from "../../utils/logger.js";
import { toolError, toolSuccess } from "./result.js";


export const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/** Charged-send limits for one account. */
export interface SendLimits {
  perMinute: number;
  perDay: number;
}
export const DEFAULT_SEND_LIMITS: SendLimits = { perMinute: 30, perDay: 1000 };

/** What the guard needs from the tool dependencies. */
export interface GuardDeps {
  authkey: AuthkeyApi;
  logger: Logger;
  /** Shared state (MongoDB in production). Without it, a memory state per Authkey account is used. */
  state?: SharedState;
  sendLimits?: SendLimits;
  /** OAuth mode: the connected customer, which scopes the guard and limits. */
  account?: { customerId: string };
}

// Single-account mode without shared state: one memory state per Authkey client.
const localStates = new WeakMap<AuthkeyApi, SharedState>();

function guardContext(deps: GuardDeps): { state: SharedState; account: string } {
  if (deps.state) return { state: deps.state, account: deps.account?.customerId ?? "local" };
  let state = localStates.get(deps.authkey);
  if (!state) localStates.set(deps.authkey, (state = new MemorySharedState()));
  return { state, account: "local" };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Counts one call, carrying `units` charged messages (more than 1 for a campaign), against the account's per-minute and per-day limits.
 * Returns a tool error when a limit is reached (nothing is sent), else undefined.
 */
export async function checkSendLimit(deps: GuardDeps, tool: string, now = Date.now(), units = 1): Promise<CallToolResult | undefined> {
  const { state, account } = guardContext(deps);
  const limits = deps.sendLimits ?? DEFAULT_SEND_LIMITS;
  const accountKey = sha256(account);
  // A campaign is one call per minute-window but uses one unit of the day limit per recipient.
  const windows: Array<[string, number, number, number]> = [
    ["minute", 60_000, limits.perMinute, 1],
    ["day", DAY_MS, limits.perDay, units],
  ];
  for (const [name, windowMs, limit, amount] of windows) {
    const key = `send:${name}:${accountKey}`;
    const { count, resetAt } = await state.hit(key, windowMs, now, amount);
    if (count > limit) {
      // Give a refused campaign's units back, or it would block smaller sends all day.
      if (amount > 1) await state.hit(key, windowMs, now, -amount);
      const wait = Math.max(1, Math.ceil((resetAt - now) / 1000));
      deps.logger.warn("send_limit_reached", { tool, window: name, limit });
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              (amount > 1
                ? `Not sent: ${amount} recipients would exceed this account's limit of ${limit} messages per ${name} on this server (${count - amount} used). `
                : `Not sent: this account reached its limit of ${limit} messages per ${name} on this server. `) +
              `Try again in ${formatWait(wait)}. Tell the user; do not retry automatically.`,
          },
        ],
      };
    }
  }
  return undefined;
}

function formatWait(seconds: number): string {
  if (seconds < 120) return `${seconds} seconds`;
  if (seconds < 7200) return `${Math.ceil(seconds / 60)} minutes`;
  return `${Math.ceil(seconds / 3600)} hours`;
}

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

/** Hash of the account, tool and payload: the stored key holds no phone number or text. */
export function fingerprint(tool: string, payload: unknown, account = "local"): string {
  return createHash("sha256").update(account).update("\0").update(tool).update("\0").update(JSON.stringify(payload)).digest("hex");
}

export function duplicateMessage(entry: Reservation, now = Date.now()): string {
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
  /** Charged messages in this send; default 1. */
  units?: number;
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
export async function runGuardedSend(deps: GuardDeps, s: GuardedSend): Promise<CallToolResult> {
  const { state, account } = guardContext(deps);
  const key = `dup:${fingerprint(s.tool, s.fingerprintPayload, account)}`;

  // Reserve BEFORE calling Authkey, atomically, so two identical calls arriving together
  // (on one instance or several) cannot both go through.
  const previous = await state.reserve(key, DUPLICATE_WINDOW_MS, { force: s.confirmDuplicate });
  if (previous) {
    deps.logger.warn("duplicate_send_blocked", { tool: s.tool, channel: s.channel, recipient: s.recipient });
    return { isError: true, content: [{ type: "text", text: duplicateMessage(previous) }] };
  }

  const limited = await checkSendLimit(deps, s.tool, Date.now(), s.units);
  if (limited) {
    await state.release(key);
    return limited;
  }

  try {
    const result = await s.send();
    if (result.logId) await state.annotate(key, result.logId).catch(() => undefined);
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
    // Forget the reservation only when Authkey clearly did not take the message. If the
    // outcome is unknown (timeout, unrecognised response) it stays, so a blind retry is blocked.
    if (isDefiniteRejection(error)) await state.release(key).catch(() => undefined);
    return toolError(s.tool, error, deps.logger);
  }
}

/** Authkey answered and refused: nothing was sent, so a retry is safe. */
function isDefiniteRejection(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code === "UNAUTHORIZED" || error.code === "VALIDATION_ERROR") return true;
  return error.code === "UPSTREAM_ERROR" && error.publicMessage.startsWith("Authkey did not accept");
}
