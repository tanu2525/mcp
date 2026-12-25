import {
  PLACEHOLDER,
  PLACEHOLDER_WITH_BRACKETS,
  type AuthkeyApi,
  type AuthkeyTemplate,
  type TemplateChannel,
} from "../../services/authkey.service.js";
import { AppError } from "../../utils/errors.js";

/**
 * Template checks shared by get_template and every template-based send tool.
 *
 * Before anything is sent, the template is looked up in the account's own template list
 * (getAllTemplate.php) and the caller's values are matched against the placeholders in
 * its text. A missing value, a misspelled variable name or a wrong number of WhatsApp
 * values is refused here, before Authkey is called, so it never becomes a charged message
 * with a hole in it.
 *
 * Placeholder styles: {#name#} (SMS, voice, email), {{1}} / {{name}} (WhatsApp) and [name] (RCS).
 * Values are always keyed by the bare name: "[name]" and "{#name#}" are both filled by "name".
 * If Authkey returns a template without its text, the variables cannot be checked; the
 * template must still exist.
 */

export const CHANNEL_NAME: Record<TemplateChannel, string> = {
  sms: "SMS",
  whatsapp: "WhatsApp",
  email: "email",
  voice: "voice",
  rcs: "RCS",
};

/** Placeholders Authkey fills itself, per channel. They are never asked of the user. */
const OTP_PLACEHOLDER = "2fa";

/** Status words that mean the template cannot be sent yet. Unknown or numeric statuses are not blocked. */
const UNUSABLE_STATUS = /reject|pending|paused|disabled|deleted|inactive|declined|unapproved|not\s*approved/i;

export interface TemplateLookup {
  channel: TemplateChannel;
  /** Template ID (WID, SID, MID, VID) or, for RCS, the template name. */
  id: string;
  /** RCS only: the sender the template belongs to. */
  senderId?: string;
}

/** Finds one template of the connected account, or explains why it cannot be used. */
export async function findTemplate(authkey: AuthkeyApi, lookup: TemplateLookup): Promise<AuthkeyTemplate> {
  const { channel, id, senderId } = lookup;
  const all = await authkey.listTemplates(channel);
  const byId = all.filter((t) => t.id === id);
  const matches = senderId ? byId.filter((t) => t.senderId === senderId) : byId;

  if (matches.length === 0) {
    const where = senderId && byId.length ? ` for sender ${senderId}` : "";
    throw new AppError(
      "NOT_FOUND",
      `No ${CHANNEL_NAME[channel]} template with ${channel === "rcs" ? "name" : "ID"} "${id}"${where} was found in this ` +
        `Authkey account. Use get_templates with channel ${channel} to see the available templates.`,
    );
  }
  if (channel === "rcs") {
    const senders = [...new Set(matches.map((t) => t.senderId).filter(Boolean))];
    if (senders.length > 1) {
      throw new AppError(
        "VALIDATION_ERROR",
        `RCS template "${id}" exists for several senders (${senders.join(", ")}). ` +
          "Ask the user which one and pass it as sender_id.",
      );
    }
    if (senders.length === 0) {
      throw new AppError(
        "NOT_FOUND",
        `RCS template "${id}" has no sender in Authkey, so it cannot be sent. Check the template in the Authkey dashboard.`,
      );
    }
  }

  const template = matches[0]!;
  if (template.status && UNUSABLE_STATUS.test(template.status)) {
    throw new AppError(
      "VALIDATION_ERROR",
      `${CHANNEL_NAME[channel]} template "${template.name}" (${template.id}) has status "${template.status}" in Authkey ` +
        "and cannot be sent until it is approved.",
    );
  }
  return template;
}

/** "{{1}}" -> "1", "{#name#}" -> "name", "[name]" -> "name". */
export function placeholderName(token: string): string {
  return token
    .replace(/^\{\{\s*|\s*\}\}$/g, "")
    .replace(/^\{#\s*|\s*#\}$/g, "")
    .replace(/^\[\s*|\s*\]$/g, "");
}

/** True for templates whose placeholders are WhatsApp-style positions: {{1}}, {{2}}... */
function isPositional(names: string[]): boolean {
  return names.length > 0 && names.every((n) => /^\d+$/.test(n));
}

export interface TemplateInputs {
  /** Names the user must give values for, in template order. */
  required: string[];
  /** Placeholders filled without the user (e.g. the recipient's name for email). */
  autoFilled: string[];
  /** True when Authkey returned the template text, so the variables could be read. */
  known: boolean;
  /** The template generates its own code ({#2fa#}): send it with send_otp. */
  isOtp: boolean;
}

/** Works out what a template needs from the user on a given channel. */
export function templateInputs(channel: TemplateChannel, template: AuthkeyTemplate): TemplateInputs {
  const names = template.variables.map(placeholderName);
  const isOtp = names.some((n) => n.toLowerCase() === OTP_PLACEHOLDER);
  const auto = new Set<string>();
  if (isOtp) for (const n of names) if (n.toLowerCase() === OTP_PLACEHOLDER) auto.add(n);
  if (channel === "email") for (const n of names) if (n.toLowerCase() === "username") auto.add(n);

  let required = names.filter((n) => !auto.has(n));
  if (channel === "whatsapp" && isPositional(required)) {
    // {{1}}..{{n}} are filled by position, so every position up to the highest is needed.
    const highest = Math.max(...required.map(Number));
    required = Array.from({ length: highest }, (_, i) => String(i + 1));
  }
  return { required, autoFilled: [...auto], known: template.body !== undefined, isOtp };
}

export interface CheckedTemplate {
  template: AuthkeyTemplate;
  /** Template text with the values filled in, when Authkey returned the text. */
  preview?: string;
}

/**
 * Checks values given by name ({ "name": "Asha" }) against a template.
 * `autoValues` are placeholders the tool fills itself (e.g. email username): used for the
 * preview, never required from the caller.
 */
export function checkNamedValues(
  channel: TemplateChannel,
  template: AuthkeyTemplate,
  values: Record<string, string>,
  autoValues: Record<string, string> = {},
): CheckedTemplate {
  const inputs = templateInputs(channel, template);
  if (inputs.isOtp) {
    throw new AppError("VALIDATION_ERROR", otpTemplateMessage(channel, template));
  }
  if (!inputs.known) return { template };

  const given = Object.keys(values);
  const missing = inputs.required.filter((n) => !values[n]?.trim());
  const unknown = given.filter((n) => !inputs.required.includes(n));
  if (missing.length || unknown.length) {
    throw new AppError("VALIDATION_ERROR", mismatchMessage(channel, template, inputs.required, missing, unknown));
  }
  return { template, preview: render(template.body!, { ...autoValues, ...values }, channel === "rcs") };
}

/** Checks WhatsApp body values given in order (first fills {{1}}) against a template. */
export function checkPositionalValues(template: AuthkeyTemplate, values: string[]): CheckedTemplate {
  const inputs = templateInputs("whatsapp", template);
  if (!inputs.known) return { template };

  if (!isPositional(inputs.required) && inputs.required.length > 0) {
    // Named WhatsApp parameters ({{name}}): still filled in order of appearance.
    if (values.length !== inputs.required.length) {
      throw new AppError(
        "VALIDATION_ERROR",
        `WhatsApp template "${template.name}" (${template.id}) has ${inputs.required.length} body variable(s) ` +
          `(${inputs.required.map((n) => `{{${n}}}`).join(", ")}) but ${values.length} value(s) were given. ` +
          "Give one value per variable, in that order.",
      );
    }
    const byName = Object.fromEntries(inputs.required.map((n, i) => [n, values[i]!]));
    return { template, preview: render(template.body!, byName) };
  }

  if (values.length !== inputs.required.length) {
    const list = inputs.required.length ? ` (${inputs.required.map((n) => `{{${n}}}`).join(", ")})` : "";
    throw new AppError(
      "VALIDATION_ERROR",
      `WhatsApp template "${template.name}" (${template.id}) has ${inputs.required.length} body variable(s)${list} ` +
        `but ${values.length} value(s) were given. Give one value per variable, in order: the first fills {{1}}.`,
    );
  }
  const byPosition = Object.fromEntries(values.map((v, i) => [String(i + 1), v]));
  return { template, preview: render(template.body!, byPosition) };
}

/**
 * Replaces {{x}} and {#x#} (and, with `brackets`, [x]) with values; placeholders without
 * a value are left as they are.
 */
export function render(body: string, values: Record<string, string>, brackets = false): string {
  const pattern = new RegExp((brackets ? PLACEHOLDER_WITH_BRACKETS : PLACEHOLDER).source, "g");
  const filled = body.replace(pattern, (token, a, b, c) => {
    const value = values[(a ?? b ?? c) as string];
    return value === undefined ? token : value;
  });
  return filled.length > 4000 ? `${filled.slice(0, 4000)}…` : filled;
}

function mismatchMessage(
  channel: TemplateChannel,
  template: AuthkeyTemplate,
  required: string[],
  missing: string[],
  unknown: string[],
): string {
  const label = `${CHANNEL_NAME[channel]} template "${template.name}" (${template.id})`;
  const needs = required.length ? `needs these variables: ${required.join(", ")}` : "has no variables";
  const parts = [`${label} ${needs}.`];
  if (missing.length) parts.push(`Missing or empty: ${missing.join(", ")}.`);
  if (unknown.length) parts.push(`Not in the template: ${unknown.join(", ")}.`);
  parts.push("Variable names must match the template exactly. Use get_template to see the template text.");
  return parts.join(" ");
}

/**
 * Looks the template up and checks the values against it. Values given as an array are
 * WhatsApp body values in order; an object holds values by variable name.
 */
export async function checkTemplate(
  authkey: AuthkeyApi,
  lookup: TemplateLookup,
  values: Record<string, string> | string[],
  autoValues: Record<string, string> = {},
): Promise<CheckedTemplate & { label: string }> {
  const template = await findTemplate(authkey, lookup);
  const checked = Array.isArray(values)
    ? checkPositionalValues(template, values)
    : checkNamedValues(lookup.channel, template, values, autoValues);
  return { ...checked, label: templateLabel(template) };
}

export function templateLabel(template: AuthkeyTemplate): string {
  return template.name === template.id ? template.name : `${template.name} (${template.id})`;
}

export function otpTemplateMessage(channel: TemplateChannel, template: AuthkeyTemplate): string {
  const label = `${CHANNEL_NAME[channel]} template "${template.name}" (${template.id}) is an OTP template ({#2fa#}).`;
  return channel === "rcs"
    ? `${label} Only Authkey's OTP API fills {#2fa#}, and that API does not cover RCS, so it cannot be sent here.`
    : `${label} Send it with send_otp (channel ${channel}), which generates the code.`;
}
