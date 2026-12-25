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

/**
 * Template variables keyed by the name used in the template, e.g. { "var1": "Asha" }.
 * `reserved` lists request fields a variable must never override (case-insensitive);
 * names matching `reservedPattern` are refused too.
 */
export function templateVariables(reserved: readonly string[], description: string, reservedPattern?: RegExp) {
  const blocked = new Set(reserved.map((r) => r.toLowerCase()));
  const isReserved = (name: string) => blocked.has(name.toLowerCase()) || (reservedPattern?.test(name) ?? false);
  return z
    .record(
      z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/, "Variable names are letters, digits, '_', '.' or '-', as written in the template"),
      z.string().max(500, "A variable value can be at most 500 characters"),
    )
    .default({})
    .refine((vars) => Object.keys(vars).length <= 20, "At most 20 variables")
    .refine((vars) => !Object.keys(vars).some(isReserved), `Variable names cannot be any of: ${reserved.join(", ")}`)
    .describe(description);
}
