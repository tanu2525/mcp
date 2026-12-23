import * as z from "zod/v4";
import { AppError } from "../utils/errors.js";

/**
 * Authkey API contract used by MCP tools.
 *
 * Tools depend only on this interface, never on HTTP details. Each instance is
 * bound to ONE customer's account, so a tool cannot reach another customer's data
 * and never sees the underlying API key.
 *
 * Implementations: authkey.mock.ts (tests, local dev) and authkey.live.ts (real API).
 * Both run raw responses through the parsers below, so they handle identical payloads.
 */
export interface AuthkeyApi {
  /** Balance, currency and account email: everything getbalance.php reports. */
  getAccount(): Promise<AuthkeyAccount>;
  sendOtp(input: SendOtpInput): Promise<OtpSubmission>;
  verifyOtp(input: VerifyOtpInput): Promise<OtpVerification>;
}

export interface AuthkeyAccount {
  balance: number;
  currency: string;
  /** Account email, when Authkey includes it. */
  email?: string;
}

export const OTP_CHANNELS = ["sms", "whatsapp", "voice", "email"] as const;
export type OtpChannel = (typeof OTP_CHANNELS)[number];

/** Query parameter that carries the template ID for each OTP channel (per Authkey docs). */
export const OTP_TEMPLATE_PARAM: Record<OtpChannel, "sid" | "wid" | "vid" | "mid"> = {
  sms: "sid",
  whatsapp: "wid",
  voice: "vid",
  email: "mid",
};

export type SendOtpInput =
  | { channel: "sms" | "whatsapp" | "voice"; templateId: string; mobile: string; countryCode: string }
  | { channel: "email"; templateId: string; email: string };

export interface OtpSubmission {
  /** Authkey log ID; needed to verify the OTP. */
  logId: string;
  /** Upstream message, e.g. "Submitted Successfully". */
  message: string;
}

export interface VerifyOtpInput {
  channel: OtpChannel;
  otp: string;
  logId: string;
}

export interface OtpVerification {
  valid: boolean;
  message: string;
}

// ---------------------------------------------------------------- parsers

/** Upstream text is shown to users, so keep it short and printable. */
export function safeUpstreamMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
}

/**
 * Response of POST https://authkey.io/restapi/getbalance.php, as documented:
 *   { "success": true, "currency": "INR", "balance": 180.426684, "email": "..." }
 * Unknown extra fields are ignored. A malformed email is dropped rather than failing the call.
 *
 * `success: false` is treated as Authkey refusing the key. The docs show no failure
 * example; with a valid key this endpoint has no other documented reason to refuse.
 */
const AccountResponseSchema = z.object({
  success: z.literal(true),
  currency: z.string().min(1),
  balance: z.coerce.number().refine(Number.isFinite, "balance must be a finite number"),
  email: z.email().optional().catch(undefined),
});

export function parseAccountResponse(raw: unknown): AuthkeyAccount {
  if (typeof raw === "object" && raw !== null && "success" in raw && raw.success === false) {
    const obj = raw as Record<string, unknown>;
    const upstream = safeUpstreamMessage(obj.message ?? obj.Message);
    throw new AppError(
      "UNAUTHORIZED",
      upstream ? `Authkey did not accept the account credentials: ${upstream}` : "Authkey did not accept the account credentials.",
      { internalMessage: "getbalance returned success=false" },
    );
  }
  const parsed = AccountResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected account response.", {
      internalMessage: `getbalance response did not match schema: ${parsed.error.message}`,
    });
  }
  const { balance, currency, email } = parsed.data;
  return email ? { balance, currency, email } : { balance, currency };
}

/**
 * Response of the send endpoint (https://api.authkey.io/request), as documented:
 *   { "LogID": "<32-char hex>", "Message": "Submitted Successfully" }
 * A response without LogID means Authkey did not accept the request.
 */
export function parseSubmitResponse(raw: unknown): OtpSubmission {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const logId = typeof obj.LogID === "string" ? obj.LogID.trim() : "";
  const message = safeUpstreamMessage(obj.Message ?? obj.message) ?? "";
  if (!logId) {
    throw new AppError(
      "UPSTREAM_ERROR",
      message ? `Authkey did not accept the request: ${message}` : "Authkey did not accept the request.",
      { internalMessage: "send response had no LogID" },
    );
  }
  return { logId, message: message || "Submitted" };
}

/**
 * Response of 2fa_verify.php, as documented:
 *   { "status": true, "message": "Valid OTP" }   (false + e.g. "OTP expired." otherwise)
 */
export function parseVerifyResponse(raw: unknown): OtpVerification {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const status = obj?.status;
  const valid = status === true || status === "true" ? true : status === false || status === "false" ? false : undefined;
  if (valid === undefined) {
    throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected OTP verification response.", {
      internalMessage: "2fa_verify response had no boolean status",
    });
  }
  return { valid, message: safeUpstreamMessage(obj?.message) ?? (valid ? "Valid OTP" : "Invalid OTP") };
}
