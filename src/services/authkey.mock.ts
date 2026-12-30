import { randomBytes } from "node:crypto";
import {
  parseAccountResponse,
  parseContactResponse,
  type AddContactInput,
  type ContactSubmission,
  parseFlashCallStatusResponse,
  parseMessageSubmitResponse,
  parseSubmitResponse,
  parseTemplatesResponse,
  parseVerifyResponse,
  parseConsoleReport,
  type ConsoleReport,
  type SendBulkSmsInput,
  type SendBulkWhatsappInput,
  type ReportQuery,
  type AuthkeyApi,
  type AuthkeyAccount,
  type AuthkeyTemplate,
  type FlashCallStatus,
  type MessageSubmission,
  type OtpSubmission,
  type OtpVerification,
  type SendEmailInput,
  type SendOtpInput,
  type SendRcsInput,
  type SendSmsInput,
  type SendVoiceInput,
  type SendWhatsappMessageInput,
  type SendWhatsappTemplateInput,
  type TemplateChannel,
  type VerifyOtpInput,
} from "./authkey.service.js";

export interface MockAuthkeyOptions {
  /** Raw getbalance.php payload to return. Defaults to the documented example. */
  accountResponse?: unknown;
  /** Raw send (api.authkey.io/request) payload. Defaults to a fresh LogID + "Submitted Successfully". */
  submitResponse?: unknown;
  /** The OTP the mock treats as correct. Default "123456". */
  validOtp?: string;
  /** Raw getAllTemplate.php payload per channel. Defaults to MOCK_TEMPLATES_RESPONSE. */
  templatesResponse?: Partial<Record<TemplateChannel, unknown>>;
  /** Raw payload returned by the message send endpoints (SMS, WhatsApp). Defaults to LogID + "Submitted Successfully". */
  messageResponse?: unknown;
  /** Raw flashcall_status.php payload. Defaults to the documented example for the requested log ID. */
  flashCallStatusResponse?: unknown;
  /** Raw report payload (WhatsApp, SMS, RCS). Defaults to a captured WhatsApp example. */
  reportResponse?: unknown;
  /** If set, every call rejects with this error (simulates network/API failures). */
  failWith?: unknown;
  /** If set, only message sends and contact adds reject with this error; template lookups still work. */
  failSendsWith?: unknown;
  /** Raw addlistdata.php payload, or a function of the contact (to vary per contact). */
  contactResponse?: unknown | ((input: AddContactInput) => unknown);
  /** Artificial latency in milliseconds. */
  delayMs?: number;
}

/** Documented example response of getbalance.php (email replaced with a placeholder). */
export const MOCK_ACCOUNT_RESPONSE = {
  success: true,
  currency: "INR",
  balance: 180.426684,
  email: "demo@example.com",
} as const;

export const MOCK_VALID_OTP = "123456";

/**
 * Sample getAllTemplate.php payloads. Authkey documents no response example, so these
 * use the field names the production Zendesk integration reads (wid, sid, mid, vid,
 * temp_name, temp_body, sender_id...). Replace with real captures once available.
 */
export const MOCK_TEMPLATES_RESPONSE: Record<TemplateChannel, unknown> = {
  whatsapp: {
    data: [
      { wid: "101", temp_name: "order_confirmation", temp_body: "Hi {{1}}, your order {{2}} is confirmed.", status: "approved", language: "en" },
      { wid: "102", temp_name: "otp_login", temp_body: "Your login code is {{1}}.", status: "approved", language: "en" },
    ],
  },
  sms: {
    data: [
      { sid: "1001", temp_name: "otp_sms", temp_body: "Use {#2fa#} as your OTP. - DEMO" },
      { sid: "1002", temp_name: "order_update", temp_body: "Dear {#var1#}, your order has shipped. - DEMO" },
    ],
  },
  email: {
    data: [{ mid: "201", temp_name: "welcome_mail", temp_body: "Welcome {#username#}! Your order {#order_id#} is confirmed." }],
  },
  voice: {
    data: [
      { vid: "301", temp_name: "voice_otp", temp_body: "Your code is {#2fa#}" },
      { vid: "302", temp_name: "delivery_call", temp_body: "Hello {#name#}, your parcel arrives today." },
    ],
  },
  rcs: {
    data: [
      { id: "9001", temp_name: "promo_card", temp_body: "Hello [name], your offer is ready.", sender_id: "69089f56a34077bfc4bb928e", sender_name: "Demo Bot" },
      { id: "9002", temp_name: "promo_card", temp_body: "Hello [name], your offer is ready.", sender_id: "69089f56a34077bfc4bb928e", sender_name: "Demo Bot" },
    ],
  },
};

/**
 * In-memory Authkey API. Returns documented response shapes and runs them through
 * the same parsers the live client uses. Sends nothing and costs nothing.
 */
export class MockAuthkeyApi implements AuthkeyApi {
  readonly calls: Array<{ method: string; input?: unknown }> = [];
  private readonly issued = new Set<string>();

  constructor(private readonly options: MockAuthkeyOptions = {}) {}

  async getAccount(): Promise<AuthkeyAccount> {
    this.calls.push({ method: "getAccount" });
    await this.simulate();
    return parseAccountResponse(this.options.accountResponse ?? MOCK_ACCOUNT_RESPONSE);
  }

  async sendOtp(input: SendOtpInput): Promise<OtpSubmission> {
    this.calls.push({ method: "sendOtp", input });
    await this.simulate();
    const result = parseSubmitResponse(
      this.options.submitResponse ?? { LogID: randomBytes(16).toString("hex"), Message: "Submitted Successfully" },
    );
    this.issued.add(result.logId);
    return result;
  }

  async verifyOtp(input: VerifyOtpInput): Promise<OtpVerification> {
    this.calls.push({ method: "verifyOtp", input });
    await this.simulate();
    const valid = this.issued.has(input.logId) && input.otp === (this.options.validOtp ?? MOCK_VALID_OTP);
    return parseVerifyResponse(valid ? { status: true, message: "Valid OTP" } : { status: false, message: "Invalid OTP" });
  }

  async listTemplates(channel: TemplateChannel): Promise<AuthkeyTemplate[]> {
    this.calls.push({ method: "listTemplates", input: channel });
    await this.simulate();
    return parseTemplatesResponse(this.options.templatesResponse?.[channel] ?? MOCK_TEMPLATES_RESPONSE[channel], channel);
  }

  async sendSms(input: SendSmsInput): Promise<MessageSubmission> {
    return this.submitMessage("sendSms", input);
  }

  async sendWhatsappTemplate(input: SendWhatsappTemplateInput): Promise<MessageSubmission> {
    return this.submitMessage("sendWhatsappTemplate", input);
  }

  async sendWhatsappMessage(input: SendWhatsappMessageInput): Promise<MessageSubmission> {
    return this.submitMessage("sendWhatsappMessage", input);
  }

  async sendEmail(input: SendEmailInput): Promise<MessageSubmission> {
    return this.submitMessage("sendEmail", input);
  }

  async sendVoice(input: SendVoiceInput): Promise<MessageSubmission> {
    return this.submitMessage("sendVoice", input);
  }

  async sendFlashCall(input: { mobile: string }): Promise<MessageSubmission> {
    return this.submitMessage("sendFlashCall", input);
  }

  async getFlashCallStatus(logId: string): Promise<FlashCallStatus> {
    this.calls.push({ method: "getFlashCallStatus", input: logId });
    await this.simulate();
    return parseFlashCallStatusResponse(
      this.options.flashCallStatusResponse ?? {
        success: true,
        data: [{ mobile: "9876543210", call_start_time: "", call_end_time: "", callerid: "", logid: logId, country_code: "91", status: "Submitted" }],
      },
      logId,
    );
  }

  async addContact(input: AddContactInput): Promise<ContactSubmission> {
    this.calls.push({ method: "addContact", input });
    await this.simulate();
    if (this.options.failSendsWith !== undefined) throw this.options.failSendsWith;
    const response = this.options.contactResponse;
    return parseContactResponse(
      typeof response === "function" ? response(input) : (response ?? { status: "Success", message: "Contact added successfully" }),
    );
  }

  async sendRcs(input: SendRcsInput): Promise<MessageSubmission> {
    return this.submitMessage("sendRcs", input);
  }

  async sendBulkWhatsapp(input: SendBulkWhatsappInput): Promise<MessageSubmission> {
    return this.submitMessage("sendBulkWhatsapp", input);
  }

  async sendBulkSms(input: SendBulkSmsInput): Promise<MessageSubmission> {
    return this.submitMessage("sendBulkSms", input);
  }

  async getMessageReport(query: ReportQuery): Promise<ConsoleReport> {
    this.calls.push({ method: "getMessageReport", input: query });
    await this.simulate();
    return parseConsoleReport(
      this.options.reportResponse ?? {
        success: true,
        message: { total: 62, delivered: 23, failed: 12, sent: 2, read: 21, submitted: 0, optout: 4 },
      },
    );
  }

  private async submitMessage(method: string, input: unknown): Promise<MessageSubmission> {
    this.calls.push({ method, input });
    await this.simulate();
    if (this.options.failSendsWith !== undefined) throw this.options.failSendsWith;
    return parseMessageSubmitResponse(
      this.options.messageResponse ?? { LogID: randomBytes(16).toString("hex"), Message: "Submitted Successfully" },
    );
  }

  private async simulate(): Promise<void> {
    if (this.options.delayMs) await new Promise((r) => setTimeout(r, this.options.delayMs));
    if (this.options.failWith !== undefined) throw this.options.failWith;
  }
}
