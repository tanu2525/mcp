import { AppError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import {
  OTP_TEMPLATE_PARAM,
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

export interface LiveAuthkeyOptions {
  apiKey: string;
  logger: Logger;
  timeoutMs: number;
  /** https://api.authkey.io: send endpoint (/request). */
  apiBaseUrl: string;
  /** https://console.authkey.io: 2FA verification and REST APIs. */
  consoleBaseUrl: string;
  /** https://authkey.io: balance endpoint. */
  webBaseUrl: string;
  /** https://napi.authkey.io: RCS campaign report. */
  napiBaseUrl?: string;
  /** Console login of THIS account, for reports. Never another account's. */
  console?: { userId: string; token: string };
  /** Injected in tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

export class LiveAuthkeyApi implements AuthkeyApi {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: LiveAuthkeyOptions) {
    if (!options.apiKey) throw new Error("LiveAuthkeyApi requires an API key");
    this.fetchImpl = options.fetch ?? fetch;
  }

  async getAccount(): Promise<AuthkeyAccount> {
    const url = this.url(this.options.webBaseUrl, "/restapi/getbalance.php", {});
    const raw = await this.call("getAccount", url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    return parseAccountResponse(raw);
  }

  async sendOtp(input: SendOtpInput): Promise<OtpSubmission> {
    const params: Record<string, string> =
      input.channel === "email"
        ? { email: input.email }
        : { mobile: input.mobile, country_code: input.countryCode };
    params[OTP_TEMPLATE_PARAM[input.channel]] = input.templateId;

    const url = this.url(this.options.apiBaseUrl, "/request", params);
    return parseSubmitResponse(await this.call("sendOtp", url, { method: "GET" }));
  }

  async verifyOtp(input: VerifyOtpInput): Promise<OtpVerification> {
    const url = this.url(this.options.consoleBaseUrl, "/api/2fa_verify.php", {
      channel: input.channel,
      otp: input.otp,
      logid: input.logId,
    });
    return parseVerifyResponse(await this.call("verifyOtp", url, { method: "GET" }));
  }

  async listTemplates(channel: TemplateChannel): Promise<AuthkeyTemplate[]> {

    const url = this.url(this.options.consoleBaseUrl, "/restapi/getAllTemplate.php", {}, false);
    const raw = await this.call("listTemplates", url, {
      method: "POST",
      headers: { Authorization: `Basic ${this.options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel }),
    });
    return parseTemplatesResponse(raw, channel);
  }

  async sendSms(input: SendSmsInput): Promise<MessageSubmission> {
 
    const url = this.url(this.options.apiBaseUrl, "/request", {
      ...input.variables,
      mobile: input.mobile,
      country_code: input.countryCode,
      sid: input.templateId,
    });
    return parseMessageSubmitResponse(await this.call("sendSms", url, { method: "GET" }, true));
  }

  async sendWhatsappTemplate(input: SendWhatsappTemplateInput): Promise<MessageSubmission> {
    const body: Record<string, unknown> = {
      country_code: input.countryCode,
      mobile: input.mobile,
      wid: input.templateId,
      type: input.header ? "media" : "text",
    };
    if (Object.keys(input.bodyValues).length) body.bodyValues = input.bodyValues;
    if (input.header) {
      body.headerValues = {
        headerData: input.header.url,
        ...(input.header.fileName ? { headerFileName: input.header.fileName } : {}),
      };
    }
    // authkey.io host: the one the production Zendesk integration uses for this endpoint.
    return this.postJson("sendWhatsappTemplate", this.options.webBaseUrl, "/restapi/requestjson.php", body);
  }

  async sendWhatsappMessage(input: SendWhatsappMessageInput): Promise<MessageSubmission> {
    const c = input.content;
    const body: Record<string, unknown> = { mobile: input.mobile, brand_number: input.brandNumber, message_type: c.type };
    if (c.type === "text") body.message = c.text;
    else if (c.type === "location") {
      Object.assign(body, { latitude: String(c.latitude), longitude: String(c.longitude) });
      if (c.name) body.name = c.name;
      if (c.address) body.address = c.address;
    } else {
      body.media_url = c.mediaUrl;
      if (c.caption) body.caption = c.caption;
    }
    return this.postJson("sendWhatsappMessage", this.options.consoleBaseUrl, "/restapi/convjson.php", body);
  }

  async sendEmail(input: SendEmailInput): Promise<MessageSubmission> {
    // As the production Zendesk integration: variables are top-level fields; the
    // tool guarantees they cannot override email / mid / username.
    const body = { ...input.variables, email: input.email, mid: input.templateId, username: input.username };
    return this.postJson("sendEmail", this.options.webBaseUrl, "/restapi/requestjson.php", body);
  }

  async sendVoice(input: SendVoiceInput): Promise<MessageSubmission> {
    if (input.kind === "tts") {
      const body = { country_code: input.countryCode, mobile: input.mobile, voice: input.text };
      return this.postJson("sendVoice", this.options.webBaseUrl, "/restapi/requestjson.php", body);
    }
    const url = this.url(this.options.apiBaseUrl, "/request", {
      ...input.variables,
      mobile: input.mobile,
      country_code: input.countryCode,
      vid: input.templateId,
    });
    return parseMessageSubmitResponse(await this.call("sendVoice", url, { method: "GET" }, true));
  }

  async sendFlashCall(input: { mobile: string }): Promise<MessageSubmission> {
    const url = this.url(this.options.consoleBaseUrl, "/restapi/flashcall.php", { mobile: input.mobile });
    return parseMessageSubmitResponse(await this.call("sendFlashCall", url, { method: "GET" }, true));
  }

  async getFlashCallStatus(logId: string): Promise<FlashCallStatus> {
    const url = this.url(this.options.consoleBaseUrl, "/restapi/flashcall_status.php", { logid: logId });
    return parseFlashCallStatusResponse(await this.call("getFlashCallStatus", url, { method: "GET" }), logId);
  }

  async addContact(input: AddContactInput): Promise<ContactSubmission> {
    // Documented (and used by the Zendesk integration) with the key IN THE BODY and no
    // auth header. Extra columns go first so they can never replace the required keys.
    const body = {
      ...input.fields,
      authkey: this.options.apiKey,
      list_name: input.listName,
      source: input.source,
      country_code: input.countryCode,
      mobile: input.mobile,
    };
    const url = this.url(this.options.consoleBaseUrl, "/restapi/addlistdata.php", {}, false);
    const raw = await this.call(
      "addContact",
      url,
      { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) },
      true,
    );
    return parseContactResponse(raw);
  }

  async sendRcs(input: SendRcsInput): Promise<MessageSubmission> {
    // Documented (and used by the Zendesk integration) with the key IN THE BODY and no
    // auth header. The body is never logged; call() scrubs the key from responses.
    const body = {
      version: "1.0",
      authkey: this.options.apiKey,
      encrpt: "0",
      template_id: input.templateName,
      country_code: input.countryCode,
      is_unicode: 0,
      sender: input.senderId,
      messages: [{ dest: [input.mobile], param: input.variables }],
    };
    const url = this.url(this.options.consoleBaseUrl, "/restapi/bulkrcs_json.php", {}, false);
    const raw = await this.call(
      "sendRcs",
      url,
      { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) },
      true,
    );
    return parseMessageSubmitResponse(raw);
  }

  async sendBulkWhatsapp(input: SendBulkWhatsappInput): Promise<MessageSubmission> {
    const headerValues = input.header
      ? { headerData: input.header.url, ...(input.header.fileName ? { headerFileName: input.header.fileName } : {}) }
      : undefined;
    return this.postJson("sendBulkWhatsapp", this.options.consoleBaseUrl, "/restapi/requestjson_v2.0.php", {
      version: "2.0",
      country_code: input.countryCode,
      wid: input.templateId,
      type: headerValues ? "media" : "text",
      data: input.recipients.map((r) => ({
        mobile: r.mobile,
        ...(headerValues ? { headerValues } : {}),
        ...(Object.keys(r.bodyValues).length ? { bodyValues: r.bodyValues } : {}),
      })),
    });
  }

  async sendBulkSms(input: SendBulkSmsInput): Promise<MessageSubmission> {
    // Documented with the key IN THE BODY and no auth header, like bulk RCS. The text already
    // has its values, so the optional per-message "param" is not needed.
    const body = {
      version: "1.0",
      authkey: this.options.apiKey,
      encrpt: "0",
      pe_id: input.entityId,
      template_id: input.dltTemplateId,
      country_code: input.countryCode,
      is_unicode: input.messages.some((m) => /[^\u0000-\u007f]/.test(m.text)) ? 1 : 0,
      sender: input.senderId,
      messages: input.messages.map((m) => ({ dest: [m.mobile], text: m.text })),
    };
    const url = this.url(this.options.consoleBaseUrl, "/restapi/bulksms_json.php", {}, false);
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    return parseMessageSubmitResponse(await this.call("sendBulkSms", url, { method: "POST", headers, body: JSON.stringify(body) }, true));
  }

  async getMessageReport(query: ReportQuery): Promise<ConsoleReport> {
    if (query.channel === "rcs") {
      return this.consoleReport("getRcsReport", this.options.napiBaseUrl ?? "https://napi.authkey.io", "/api/v1/rcsCampReport", {
        method: "campaign_report",
        from_date: query.dateFrom,
        to_date: query.dateTo,
      });
    }
    return this.consoleReport("getMessageReport", this.options.consoleBaseUrl, `/api/${query.channel}_report.php`, {
      method: "summary",
      date_from: query.dateFrom,
      date_to: query.dateTo,
    });
  }

  // ---------------------------------------------------------------- internals

  private consoleLogin(): { userId: string; token: string } {
    if (this.options.console) return this.options.console;
    throw new AppError(
      "FORBIDDEN",
      "Message reports are not set up for this Authkey account: they need its console user ID and token on the server.",
    );
  }

  private async consoleReport(operation: string, base: string, path: string, params: Record<string, string>): Promise<ConsoleReport> {
    const { userId, token } = this.consoleLogin();
    const body = JSON.stringify({ ...params, user_id: Number(userId), token });
    const init = { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body };
    return parseConsoleReport(await this.consoleCall(operation, this.url(base, path, {}, false), init));
  }

  /** call(), but a refusal is about the console token, not the API key. */
  private async consoleCall(operation: string, url: URL, init: RequestInit): Promise<unknown> {
    try {
      return await this.call(operation, url, init);
    } catch (error) {
      if (error instanceof AppError && error.code === "UNAUTHORIZED") {
        throw new AppError("UNAUTHORIZED", "Authkey rejected the console token. It may have expired; update it on the server.");
      }
      throw error;
    }
  }

  /** POST JSON with the key in the Authorization header (never in the URL or body). */
  private async postJson(operation: string, base: string, path: string, body: unknown): Promise<MessageSubmission> {
    const url = this.url(base, path, {}, false);
    const raw = await this.call(
      operation,
      url,
      {
        method: "POST",
        headers: { Authorization: `Basic ${this.options.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      true,
    );
    return parseMessageSubmitResponse(raw);
  }

  private url(base: string, path: string, params: Record<string, string>, keyInQuery = true): URL {
    const url = new URL(path, base);
    if (keyInQuery) url.searchParams.set("authkey", this.options.apiKey);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  }

  /** allowText: send endpoints may answer plain text; return it for the parser instead of failing. */
  private async call(operation: string, url: URL, init: RequestInit, allowText = false): Promise<unknown> {
    const target = { operation, host: url.host, path: url.pathname };
    const started = Date.now();

    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.options.timeoutMs) });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      this.options.logger.warn("authkey_request_failed", { ...target, timedOut, error: this.scrubError(error) });
      throw timedOut
        ? new AppError("UPSTREAM_TIMEOUT", "Authkey did not respond in time. Please try again.")
        : new AppError("UPSTREAM_ERROR", "Could not reach Authkey. Please try again later.");
    }

    const text = this.scrub(await response.text());
    this.options.logger.info("authkey_request", { ...target, status: response.status, durationMs: Date.now() - started });

    if (response.status === 401 || response.status === 403) {
      throw new AppError("UNAUTHORIZED", "Authkey rejected the API key. Check that the account's Authkey is correct.");
    }
    if (!response.ok) {
      throw new AppError("UPSTREAM_ERROR", `Authkey returned an error (HTTP ${response.status}).`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (allowText) return text;
      this.options.logger.warn("authkey_non_json_response", { ...target, status: response.status, bodyLength: text.length });
      throw new AppError("UPSTREAM_ERROR", "Authkey returned an unexpected (non-JSON) response.");
    }
  }

  private scrub(text: string): string {
    const clean = text.split(this.options.apiKey).join("[REDACTED]");
    return this.options.console ? clean.split(this.options.console.token).join("[REDACTED]") : clean;
  }

  private scrubError(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    return { name: error.name, message: this.scrub(error.message) };
  }
}
