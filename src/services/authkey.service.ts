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
  /** Adds one contact to a contact list (the list is created by Authkey if needed). */
  addContact(input: AddContactInput): Promise<ContactSubmission>;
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
  /** Approved email template (restapi/requestjson.php with email + mid). */
  sendEmail(input: SendEmailInput): Promise<MessageSubmission>;
  /** Voice call: approved voice template (vid) or text-to-speech. */
  sendVoice(input: SendVoiceInput): Promise<MessageSubmission>;
  /** Flash (missed) call to a number (restapi/flashcall.php). */
  sendFlashCall(input: { mobile: string }): Promise<MessageSubmission>;
  /** Status of a flash call (restapi/flashcall_status.php). */
  getFlashCallStatus(logId: string): Promise<FlashCallStatus>;
  /** RCS template message to one number (restapi/bulkrcs_json.php). */
  sendRcs(input: SendRcsInput): Promise<MessageSubmission>;
  /** One WhatsApp template to up to 200 numbers (restapi/requestjson_v2.0.php). */
  sendBulkWhatsapp(input: SendBulkWhatsappInput): Promise<MessageSubmission>;
  /** One SMS template to many numbers (restapi/bulksms_json.php). */
  sendBulkSms(input: SendBulkSmsInput): Promise<MessageSubmission>;
  /** Account-wide message totals of one channel for a date range. */
  getMessageReport(query: ReportQuery): Promise<ConsoleReport>;
}

export interface SendEmailInput {
  email: string;
  /** Email template MID. */
  templateId: string;
  /** Recipient name; Authkey's "username" field. */
  username: string;
  /** Template variables, sent as top-level fields named after the variable. */
  variables: Record<string, string>;
}

export type SendVoiceInput =
  | { kind: "template"; mobile: string; countryCode: string; templateId: string; variables: Record<string, string> }
  | { kind: "tts"; mobile: string; countryCode: string; text: string };

/** One contact for a contact list (console.authkey.io/restapi/addlistdata.php). */
export interface AddContactInput {
  /** Letters only, as Authkey requires. */
  listName: string;
  /** Where the contact came from, e.g. "Zoho". */
  source: string;
  mobile: string;
  countryCode: string;
  /** Extra columns such as name, email or platform. */
  fields: Record<string, string>;
}

export interface ContactSubmission {
  message: string;
}

export interface SendRcsInput {
  mobile: string;
  countryCode: string;
  /** RCS template NAME (Authkey's template_id for RCS). */
  templateName: string;
  /** Sender (bot) ID the template belongs to. */
  senderId: string;
  variables: Record<string, string>;
}

export interface SendBulkWhatsappInput {
  countryCode: string;
  /** WhatsApp template WID. */
  templateId: string;
  /** Numbers without country code, each with its body values by position ("1", "2"...). */
  recipients: Array<{ mobile: string; bodyValues: Record<string, string> }>;
  /** Media header, the same for every recipient. */
  header?: { url: string; fileName?: string };
}

export interface SendBulkSmsInput {
  countryCode: string;
  senderId: string;
  /** DLT principal entity ID (pe_id). */
  entityId: string;
  /** DLT template ID, not the Authkey SID. */
  dltTemplateId: string;
  /** Final text per number, with the template values already filled in. */
  messages: Array<{ mobile: string; text: string }>;
}

export interface FlashCallStatus {
  logId: string;
  /** As reported by Authkey, e.g. "Submitted". */
  status: string;
  mobile?: string;
  countryCode?: string;
  callerId?: string;
  callStartTime?: string;
  callEndTime?: string;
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
  if (body) result.body = truncate(body, 20000);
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
    // RCS templates mark their variables with square brackets: "Hello [name]".
    .map((template) => ({
      ...template,
      id: template.name,
      variables: template.body ? extractVariables(template.body, true) : template.variables,
    }))
    .filter((template) => {
      const key = `${template.name}|${template.senderId ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * {{1}}, {{name}}, {#var#}: the placeholder styles Authkey templates use.
 * With `brackets` (RCS templates), [name] is a placeholder too.
 */
export function extractVariables(body: string, brackets = false): string[] {
  const found = new Set<string>();
  const pattern = brackets ? PLACEHOLDER_WITH_BRACKETS : PLACEHOLDER;
  for (const match of body.matchAll(pattern)) {
    if (match[1]) found.add(`{{${match[1]}}}`);
    else if (match[2]) found.add(`{#${match[2]}#}`);
    else if (match[3]) found.add(`[${match[3]}]`);
  }
  return [...found];
}

export const PLACEHOLDER = /\{\{\s*([\w.-]{1,40})\s*\}\}|\{#\s*([\w.-]{1,40})\s*#\}/g;
export const PLACEHOLDER_WITH_BRACKETS = /\{\{\s*([\w.-]{1,40})\s*\}\}|\{#\s*([\w.-]{1,40})\s*#\}|\[\s*([\w.-]{1,40})\s*\]/g;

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

/**
 * Response of addlistdata.php. Authkey documents no response example, so the same
 * success / failure markers as message sends are used.
 */
export function parseContactResponse(raw: unknown): ContactSubmission {
  const obj = isRecord(raw) ? raw : {};
  const message = safeUpstreamMessage(obj.Message ?? obj.message ?? obj.msg ?? obj.error ?? (typeof raw === "string" ? raw : undefined));
  const statusText = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
  const saidSuccess = obj.success === true || obj.status === true || statusText.startsWith("success");

  const failed =
    obj.success === false ||
    obj.status === false ||
    ["false", "error", "failed", "failure", "fail"].includes(statusText) ||
    (!saidSuccess && message !== undefined && FAILURE_WORDS.test(message));
  if (failed) {
    throw new AppError(
      "UPSTREAM_ERROR",
      message ? `Authkey did not add the contact: ${message}` : "Authkey did not add the contact.",
      { internalMessage: "contact response reported failure" },
    );
  }
  if (!saidSuccess && !(message !== undefined && CONTACT_SUCCESS_WORDS.test(message))) {
    throw new AppError(
      "UPSTREAM_ERROR",
      "Authkey returned an unrecognised response, so the contact MAY have been added. Check the list in the Authkey dashboard before retrying.",
      { internalMessage: "contact response had neither success nor failure markers" },
    );
  }
  return { message: message ?? "Contact added" };
}

const CONTACT_SUCCESS_WORDS = /added|inserted|saved|created|updated|success|exists/i;

const FAILURE_WORDS = /invalid|error|fail|insufficient|expired|unauthori[sz]ed|not\s+(found|approved|valid|allowed|registered|sent)/i;
const SUCCESS_WORDS = /submitted|accepted|queued|success|sent/i;

/**
 * Response of GET console.authkey.io/restapi/flashcall_status.php?logid=, as documented:
 *   { "success": true, "data": [{ "mobile", "call_start_time", "call_end_time", "callerid",
 *     "logid", "country_code", "status": "Submitted" }] }
 * Only "Submitted" appears in the docs; other values are passed through as reported.
 */
export function parseFlashCallStatusResponse(raw: unknown, logId: string): FlashCallStatus {
  const obj = isRecord(raw) ? raw : {};
  if (obj.success === false) {
    const upstream = safeUpstreamMessage(obj.message ?? obj.Message);
    throw new AppError("NOT_FOUND", upstream ? `Authkey has no flash call status: ${upstream}` : "Authkey has no status for this flash call log ID.");
  }
  const rows = Array.isArray(obj.data) ? obj.data.filter(isRecord) : undefined;
  if (!rows) {
    throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected flash call status response.", {
      internalMessage: "flashcall_status response had no data array",
    });
  }
  const row = rows.find((r) => first(r.logid) === logId) ?? rows[0];
  if (!row) throw new AppError("NOT_FOUND", "Authkey has no status for this flash call log ID.");

  const result: FlashCallStatus = { logId, status: first(row.status) ?? "unknown" };
  const add = (key: keyof FlashCallStatus, value: unknown) => {
    const v = first(value);
    if (v) (result as unknown as Record<string, string>)[key] = v;
  };
  add("mobile", row.mobile);
  add("countryCode", row.country_code);
  add("callerId", row.callerid);
  add("callStartTime", row.call_start_time);
  add("callEndTime", row.call_end_time);
  return result;
}

// ---------------------------------------------------------------- console reports

export const REPORT_CHANNELS = ["whatsapp", "sms", "rcs"] as const;
export type ReportChannel = (typeof REPORT_CHANNELS)[number];
/** Dates are YYYY-MM-DD, both included. */
export interface ReportQuery {
  channel: ReportChannel;
  dateFrom: string;
  dateTo: string;
}

export type ReportRow = Record<string, string | number | boolean>;
export interface ConsoleReport {
  /** Numeric summary fields, e.g. { total: 62, delivered: 23 }. */
  totals: Record<string, number>;
  rows: ReportRow[];
}

/**
 * Response of the console report endpoints. Seen for whatsapp_report.php:
 *   { "success": true, "message": { "total": 62, "delivered": 23, ... } }
 * No sample exists for the RCS report, so a summary object and a
 * list of rows are both read, under the usual keys.
 */
export function parseConsoleReport(raw: unknown): ConsoleReport {
  const obj = isRecord(raw) ? raw : {};
  const text = safeUpstreamMessage(obj.message ?? obj.msg ?? obj.error);
  if (text && /\bno\s+(data|records?|results?)\b/i.test(text)) return { totals: {}, rows: [] };
  if (obj.success === false || obj.status === false || /^(false|error|fail(ed|ure)?)$/i.test(String(obj.status ?? ""))) {
    throw new AppError(
      "UPSTREAM_ERROR",
      `Authkey could not return the report${text ? `: ${text}` : ""}. If this keeps happening, the console token may have expired.`,
      { internalMessage: "console report reported failure" },
    );
  }

  const payload = [raw, obj.message, obj.data, obj.result, obj.results, obj.report].find(
    (v, i) => Array.isArray(v) || (i > 0 && isRecord(v)),
  );
  if (Array.isArray(payload)) return { totals: {}, rows: toRows(payload) };
  if (isRecord(payload)) {
    const totals: Record<string, number> = {};
    for (const [key, value] of Object.entries(payload)) {
      const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      if (Number.isFinite(n) && !SECRET_FIELD.test(key)) totals[key] = n;
    }
    const nested = Object.values(payload).find(Array.isArray);
    if (nested || Object.keys(totals).length) return { totals, rows: nested ? toRows(nested) : [] };
  }
  throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected report response.", {
    internalMessage: `console report had no summary or rows (keys: ${Object.keys(obj).slice(0, 20).join(", ")})`,
  });
}

const SECRET_FIELD = /token|authkey|api_?key|password|secret|^user_?id$/i;

/** Keeps scalar fields only, without credentials. */
function toRows(list: unknown[]): ReportRow[] {
  return list.filter(isRecord).map((item) => {
    const row: ReportRow = {};
    for (const [key, value] of Object.entries(item)) {
      if (SECRET_FIELD.test(key)) continue;
      if (typeof value === "string") row[key] = truncate(safeText(value), 500);
      else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) row[key] = value;
    }
    return row;
  });
}
