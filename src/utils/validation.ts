import * as z from "zod/v4";

/** Shared Zod field schemas, so every tool validates recipients the same way. */

export const MobileNumber = z
  .string()
  .trim()
  .regex(/^\d{6,15}$/, "Mobile number must be 6-15 digits, without '+', spaces or the country code")
  .describe("Recipient mobile number without '+' or country code, e.g. 9876543210");

export const CountryCode = z
  .string()
  .trim()
  .regex(/^\d{1,4}$/, "Country code must be 1-4 digits without '+', e.g. 91")
  .describe("Recipient country dialing code without '+', e.g. 91 for India");

export const EmailAddress = z.email("Must be a valid email address").describe("Recipient email address");

export const TemplateId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "Template ID must be 1-64 letters, digits, '_' or '-'")
  .describe("Authkey template ID from the Authkey dashboard");

export const LogId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{8,64}$/, "Log ID must be 8-64 letters or digits")
  .describe("Log ID returned by Authkey when the message was submitted");

/** Mask a phone number or email for logs and responses: ******3210, ab***@example.com */
export function maskRecipient(value: string): string {
  if (value.includes("@")) {
    const [name = "", domain = ""] = value.split("@");
    return `${name.slice(0, 2)}***@${domain}`;
  }
  return value.length > 4 ? `${"*".repeat(value.length - 4)}${value.slice(-4)}` : "****";
}
