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
  /** All templates of one channel (getAllTemplate.php). */
  listTemplates(channel: TemplateChannel): Promise<AuthkeyTemplate[]>;
  /** Approved SMS template to one number (api.authkey.io/request?sid=...). */
  sendSms(input: SendSmsInput): Promise<MessageSubmission>;
  /** Approved WhatsApp template to one number (restapi/requestjson.php). */
  sendWhatsappTemplate(input: SendWhatsappTemplateInput): Promise<MessageSubmission>;
  /** Free-form WhatsApp message inside the 24-hour service window (restapi/convjson.php). */
  sendWhatsappMessage(input: SendWhatsappMessageInput): Promise<MessageSubmission>;
}

export interface SendSmsInput {
  mobile: string;
  countryCode: string;
  /** SMS template SID. */
  templateId: string;
  /** Template variables, keyed by the variable name defined in the template. */
  variables: Record<string, string>;
}

export interface SendWhatsappTemplateInput {
  mobile: string;
  countryCode: string;
  /** WhatsApp template WID. */
  templateId: string;
  /** Body variables keyed by position ("1", "2"...), as Authkey's bodyValues. */
  bodyValues: Record<string, string>;
  /** Media header (image, video or document URL); makes it a "media" send. */
  header?: { url: string; fileName?: string };
}

export const WHATSAPP_MESSAGE_TYPES = ["text", "image", "document", "video", "audio", "location"] as const;

export type WhatsappMessageContent =
  | { type: "text"; text: string }
  | { type: "image" | "document" | "video" | "audio"; mediaUrl: string; caption?: string }
  | { type: "location"; latitude: number; longitude: number; name?: string; address?: string };

export interface SendWhatsappMessageInput {
  /** Recipient in international format without "+", e.g. 919876543210. */
  mobile: string;
  /** The account's WhatsApp business number, international format without "+". */
  brandNumber: string;
  content: WhatsappMessageContent;
}

export interface MessageSubmission {
  /** Authkey log ID, when the response includes one. */
  logId?: string;
  /** Upstream message, e.g. "Submitted Successfully". */
  message: string;
}

export const TEMPLATE_CHANNELS = ["whatsapp", "sms", "email", "voice", "rcs"] as const;
export type TemplateChannel = (typeof TEMPLATE_CHANNELS)[number];

export interface AuthkeyTemplate {
  /**
   * Value to pass as the template ID when sending: wid / sid / mid / vid.
   * For RCS this is the template NAME, which is what Authkey's RCS send API expects.
   */
  id: string;
  name: string;
  /** Template text, when Authkey returns it. */
  body?: string;
  /** Placeholders found in the body, e.g. {{1}} or {#name#}. */
  variables: string[];
  /** RCS: the sender (bot) the template belongs to; required when sending. */
  senderId?: string;
  senderName?: string;
  /** Approval status, language, category, when Authkey returns them. */
  status?: string;
  language?: string;
  category?: string;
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

/**
 * Response of POST https://console.authkey.io/restapi/getAllTemplate.php ({ channel }).
 *
 * The docs give no response example. This mirrors the parsing of the production
 * Zendesk integration: the list may be the body itself or sit under
 * templates / data / results / template / templatesData (one level of nesting too),
 * and each channel uses its own id field (wid, sid, mid, vid, template_id...).
 * Entries without an id are skipped. The body may also arrive as a JSON string.
 */
export function parseTemplatesResponse(raw: unknown, channel: TemplateChannel): AuthkeyTemplate[] {
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected template response.", {
        internalMessage: "getAllTemplate returned an unparseable string",
      });
    }
  }

  if (isRecord(data) && (data.success === false || data.status === false)) {
    const upstream = safeUpstreamMessage(data.message ?? data.Message);
    throw new AppError(
      "UPSTREAM_ERROR",
      upstream ? `Authkey could not list templates: ${upstream}` : "Authkey could not list templates.",
      { internalMessage: "getAllTemplate reported failure" },
    );
  }

  const list = findTemplateArray(data);
  if (!list) {
    throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected template response.", {
      internalMessage: "getAllTemplate response had no template array",
    });
  }

  const templates = list.filter(isRecord).map(normalizeTemplate).filter((t): t is AuthkeyTemplate => t !== null);
  return channel === "rcs" ? toRcsTemplates(templates) : templates;
}

const LIST_KEYS = ["templates", "data", "results", "template", "templatesData"] as const;

function findTemplateArray(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (!isRecord(data)) return undefined;
  for (const key of LIST_KEYS) {
    const value = data[key];
    if (Array.isArray(value)) return value;
    if (isRecord(value)) {
      for (const inner of ["templates", "data", "results"] as const) {
        if (Array.isArray(value[inner])) return value[inner] as unknown[];
      }
    }
  }
  // "No templates" is often an empty object or a message without a list.
  return LIST_KEYS.some((k) => k in data) ? [] : undefined;
}

function normalizeTemplate(t: Record<string, unknown>): AuthkeyTemplate | null {
  const id = first(t.template_id, t.templateId, t.wid, t.sid, t.mid, t.vid, t.id, t._id, t.temp_name);
  if (!id) return null;
  const body = first(t.temp_body, t.template_body, t.email_body, t.html, t.body, t.content, t.message);
  const result: AuthkeyTemplate = {
    id,
    name: first(t.temp_name, t.template_name, t.templateName, t.name, t.title, t.subject) ?? id,
    variables: body ? extractVariables(body) : [],
  };
  if (body) result.body = truncate(body, 2000);
  const senderId = first(t.sender_id, t.senderId, t.senderid, t.bot_id, t.botId, t.botid, t.sender);
  if (senderId) result.senderId = senderId;
  const senderName = first(t.sender_name, t.senderName, t.sendername, t.bot_name, t.botName, t.brand_name);
  if (senderName) result.senderName = senderName;
  const status = first(t.status, t.temp_status, t.template_status, t.approval_status);
  if (status) result.status = status;
  const language = first(t.language, t.lang, t.temp_language);
  if (language) result.language = language;
  const category = first(t.category, t.temp_category, t.template_category);
  if (category) result.category = category;
  return result;
}

/**
 * RCS templates are sent by NAME from a SENDER ID, not by internal id.
 * The same name can exist once per sender, so each name + sender pair is one entry.
 */
function toRcsTemplates(templates: AuthkeyTemplate[]): AuthkeyTemplate[] {
  const seen = new Set<string>();
  return templates
    .map((template) => ({ ...template, id: template.name }))
    .filter((template) => {
      const key = `${template.name}|${template.senderId ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** {{1}}, {{name}}, {#var#}: the placeholder styles Authkey templates use. */
export function extractVariables(body: string): string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(/\{\{\s*([\w.-]{1,40})\s*\}\}|\{#\s*([\w.-]{1,40})\s*#\}/g)) {
    found.add(match[1] ? `{{${match[1]}}}` : `{#${match[2]}#}`);
  }
  return [...found];
}

function first(...values: unknown[]): string | undefined {
  for (const value of values) {
    if ((typeof value === "string" || typeof value === "number") && String(value).trim()) {
      return safeText(String(value));
    }
  }
  return undefined;
}

function safeText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, "").trim();
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Response of the message send endpoints (/request, requestjson.php, convjson.php).
 *
 * Documented: { "LogID": "...", "Message": "Submitted Successfully" } and, for the bulk
 * JSON APIs, { "status": "Success", "code": 200, "LogID": ..., "Message": ... }.
 * requestjson.php and convjson.php have no documented response, so success and failure
 * are recognised by the same markers the production Zendesk integration relies on.
 *
 * A response that is neither clearly accepted nor clearly rejected is reported as an
 * error that says the message MAY have been sent: retrying blindly could charge twice.
 */
export function parseMessageSubmitResponse(raw: unknown): MessageSubmission {
  const obj = isRecord(raw) ? raw : {};
  const logId = first(obj.LogID, obj.logId, obj.log_id, obj.logid);
  const message = safeUpstreamMessage(obj.Message ?? obj.message ?? obj.msg ?? obj.error ?? (typeof raw === "string" ? raw : undefined));
  const statusText = typeof obj.status === "string" ? obj.status.toLowerCase() : "";

  const failed =
    obj.success === false ||
    obj.status === false ||
    ["false", "error", "failed", "failure", "fail"].includes(statusText) ||
    (!logId && message !== undefined && FAILURE_WORDS.test(message));
  if (failed && !logId) {
    throw new AppError(
      "UPSTREAM_ERROR",
      message ? `Authkey did not accept the message: ${message}` : "Authkey did not accept the message.",
      { internalMessage: "send response reported failure" },
    );
  }

  const accepted =
    Boolean(logId) ||
    obj.success === true ||
    obj.status === true ||
    statusText.startsWith("success") ||
    (message !== undefined && SUCCESS_WORDS.test(message));
  if (!accepted) {
    throw new AppError(
      "UPSTREAM_ERROR",
      "Authkey returned an unrecognised response, so the message MAY have been sent. Check the Authkey dashboard before retrying.",
      { internalMessage: "send response had neither success nor failure markers" },
    );
  }

  const result: MessageSubmission = { message: message ?? "Submitted" };
  if (logId) result.logId = logId;
  return result;
}

const FAILURE_WORDS = /invalid|error|fail|insufficient|expired|unauthori[sz]ed|not\s+(found|approved|valid|allowed|registered|sent)/i;
const SUCCESS_WORDS = /submitted|accepted|queued|success|sent/i;
