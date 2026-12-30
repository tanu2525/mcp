/**
 * OAuth scopes. Read-only access is separate from anything that sends (and is charged)
 * or changes account data, so a customer can grant an AI app read access only.
 */

export const SCOPES = {
  read: "authkey:read",
  send: "authkey:send",
  contacts: "authkey:contacts",
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

export const ALL_SCOPES: Scope[] = [SCOPES.read, SCOPES.send, SCOPES.contacts];

/** Shown on the consent page. */
export const SCOPE_LABELS: Record<Scope, string> = {
  "authkey:read": "See your balance, account email, templates and message reports",
  "authkey:send": "Send SMS, WhatsApp, email, voice and RCS messages, SMS and WhatsApp campaigns and OTPs (charged to your account)",
  "authkey:contacts": "Add contacts to your contact lists",
};

/** The scope each tool needs. Every registered tool must be listed (checked by a test). */
export const TOOL_SCOPES: Record<string, Scope | null> = {
  get_server_status: null,
  disconnect_authkey: null,
  check_balance: SCOPES.read,
  get_account_info: SCOPES.read,
  validate_authkey_credentials: SCOPES.read,
  get_templates: SCOPES.read,
  get_template: SCOPES.read,
  get_flash_call_status: SCOPES.read,
  get_message_report: SCOPES.read,
  create_whatsapp_campaign: SCOPES.send,
  create_sms_campaign: SCOPES.send,
  send_otp: SCOPES.send,
  verify_otp: SCOPES.send,
  send_sms: SCOPES.send,
  send_whatsapp_template: SCOPES.send,
  send_whatsapp: SCOPES.send,
  send_email: SCOPES.send,
  send_voice: SCOPES.send,
  send_flash_call: SCOPES.send,
  send_rcs: SCOPES.send,
  add_contact: SCOPES.contacts,
  add_contacts: SCOPES.contacts,
};

/** Scope a tool needs; unknown tools need every scope, so a new tool is never accidentally open. */
export function requiredScope(tool: string): Scope[] {
  if (!(tool in TOOL_SCOPES)) return ALL_SCOPES;
  const scope = TOOL_SCOPES[tool];
  return scope ? [scope] : [];
}

/** Parses a space-separated scope string; unknown scopes are dropped. */
export function parseScopes(value: string | undefined): Scope[] {
  if (!value) return [];
  const wanted = new Set(value.split(/\s+/).filter(Boolean));
  return ALL_SCOPES.filter((s) => wanted.has(s));
}
