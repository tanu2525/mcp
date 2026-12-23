import { randomBytes } from "node:crypto";
import {
  parseAccountResponse,
  parseSubmitResponse,
  parseVerifyResponse,
  type AuthkeyApi,
  type AuthkeyAccount,
  type OtpSubmission,
  type OtpVerification,
  type SendOtpInput,
  type VerifyOtpInput,
} from "./authkey.service.js";

export interface MockAuthkeyOptions {
  /** Raw getbalance.php payload to return. Defaults to the documented example. */
  accountResponse?: unknown;
  /** Raw send (api.authkey.io/request) payload. Defaults to a fresh LogID + "Submitted Successfully". */
  submitResponse?: unknown;
  /** The OTP the mock treats as correct. Default "123456". */
  validOtp?: string;
  /** If set, every call rejects with this error (simulates network/API failures). */
  failWith?: unknown;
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

  private async simulate(): Promise<void> {
    if (this.options.delayMs) await new Promise((r) => setTimeout(r, this.options.delayMs));
    if (this.options.failWith !== undefined) throw this.options.failWith;
  }
}
