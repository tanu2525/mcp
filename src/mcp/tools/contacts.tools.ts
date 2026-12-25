import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AddContactInput } from "../../services/authkey.service.js";
import { AppError } from "../../utils/errors.js";
import { CountryCode, MobileNumber, maskRecipient, templateVariables } from "../../utils/validation.js";
import type { ToolDeps } from "../server.js";
import { toolError, toolSuccess } from "./result.js";

/**
 * Contact list tools. Authkey documents one contact operation: add a contact to a list,
 * POST console.authkey.io/restapi/addlistdata.php with
 *   { ...extra columns, authkey, list_name, source, country_code, mobile }
 * (as the production Zendesk integration sends it). There is no documented endpoint to
 * list contact lists or read their contacts, so none is exposed.
 * add_contacts is a loop over the same endpoint, capped and behind explicit confirmation.
 */

export const MAX_CONTACTS_PER_CALL = 100;
const CONCURRENCY = 4;

const ListName = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{1,50}$/, "List name: letters only (A-Z, a-z), no spaces, numbers or special characters")
  .describe("Contact list name in Authkey: letters only, no spaces, numbers or special characters (e.g. 'Customers')");

const Source = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9 _.-]{1,50}$/, "Source: letters, digits, spaces, '_', '.' or '-' (max 50)")
  .default("MCP")
  .describe("Where the contacts come from, e.g. 'Zoho', 'Shopify' or 'Website'. Defaults to 'MCP'.");

const Fields = templateVariables(
  ["authkey", "list_name", "source", "country_code", "mobile"],
  "Extra contact columns, e.g. { \"name\": \"Asha\", \"email\": \"asha@example.com\", \"platform\": \"Shopify\" }. " +
    "Up to 20; names are letters, digits, '_', '.' or '-'. The number, country code, list and source have their own fields.",
);

const ContactOutput = z.object({
  status: z.literal("added").describe("Authkey accepted the contact for the list"),
  list_name: z.string(),
  source: z.string(),
  recipient: z.string().describe("Masked number"),
  fields: z.array(z.string()).describe("Names of the extra columns sent"),
  message: z.string().describe("Message returned by Authkey"),
});

const BulkResult = z.object({
  index: z.number().int().describe("Position in the contacts array, from 0"),
  recipient: z.string().describe("Masked number"),
  status: z
    .enum(["added", "failed", "unknown", "skipped"])
    .describe(
      "added: accepted by Authkey. failed: Authkey refused it. unknown: no clear answer (it MAY have been added; check " +
        "the dashboard before retrying). skipped: not attempted because the Authkey key was refused.",
    ),
  message: z.string(),
});

const BulkOutput = z.object({
  list_name: z.string(),
  source: z.string(),
  total: z.number().int(),
  added: z.number().int(),
  failed: z.number().int(),
  unknown: z.number().int(),
  skipped: z.number().int(),
  results: z.array(BulkResult),
});

const BulkContact = z.object({
  mobile: MobileNumber,
  country_code: CountryCode.optional().describe("Overrides the default country_code for this contact"),
  fields: Fields,
});

const AddContactsArgs = z
  .object({
    list_name: ListName,
    source: Source,
    country_code: CountryCode.describe("Default country code for contacts that do not give their own, e.g. 91"),
    contacts: z.array(BulkContact).min(1).max(MAX_CONTACTS_PER_CALL).describe(`1 to ${MAX_CONTACTS_PER_CALL} contacts`),
    confirmed: z
      .literal(true, { message: "Show the user the list name and the contacts, get their OK, then pass confirmed: true" })
      .describe(
        "Must be true: set it only after showing the user the list name and the contacts to add, and getting their OK.",
      ),
  })
  .superRefine((a, ctx) => {
    const seen = new Map<string, number>();
    a.contacts.forEach((c, i) => {
      const key = `${c.country_code ?? a.country_code}${c.mobile}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["contacts", i, "mobile"],
          message: `Duplicate number: same as contacts[${seen.get(key)}]`,
        });
      } else seen.set(key, i);
    });
  });

export function registerContactTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "add_contact",
    {
      title: "Add contact to an Authkey list",
      description:
        "Add ONE contact (mobile number plus extra columns such as name, email or platform) to a contact list in the " +
        "connected Authkey account. List names are letters only. Changes the account's data: confirm the list name and " +
        "the contact with the user first. Authkey offers no API to read lists back, so check them in the Authkey dashboard.",
      inputSchema: z.object({
        list_name: ListName,
        mobile: MobileNumber,
        country_code: CountryCode,
        source: Source,
        fields: Fields,
      }),
      outputSchema: ContactOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const input: AddContactInput = {
        listName: args.list_name,
        source: args.source,
        mobile: args.mobile,
        countryCode: args.country_code,
        fields: args.fields,
      };
      const recipient = maskRecipient(`${args.country_code}${args.mobile}`);
      try {
        const result = await deps.authkey.addContact(input);
        const fields = Object.keys(args.fields);
        deps.logger.info("contact_added", { listName: args.list_name, recipient, fields });
        return toolSuccess(
          `Contact ${recipient} added to Authkey list "${args.list_name}" (source: ${args.source}). Authkey said: "${result.message}".`,
          { status: "added", list_name: args.list_name, source: args.source, recipient, fields, message: result.message },
        );
      } catch (error) {
        return toolError("add_contact", error, deps.logger);
      }
    },
  );

  server.registerTool(
    "add_contacts",
    {
      title: "Add several contacts to an Authkey list",
      description:
        `Add up to ${MAX_CONTACTS_PER_CALL} contacts to one contact list in the connected Authkey account, each with ` +
        "its mobile number and extra columns (name, email, platform...). Before calling, show the user the list name " +
        "and every contact, and get their OK; then pass confirmed: true. Never add contacts the user did not provide " +
        "or approve. Each contact is reported separately: added, failed, unknown or skipped.",
      inputSchema: AddContactsArgs,
      outputSchema: BulkOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const results: Array<z.infer<typeof BulkResult>> = args.contacts.map((c, index) => ({
        index,
        recipient: maskRecipient(`${c.country_code ?? args.country_code}${c.mobile}`),
        status: "skipped" as const,
        message: "Not attempted.",
      }));
      let keyRefused = false;
      let next = 0;

      const worker = async () => {
        while (!keyRefused && next < args.contacts.length) {
          const index = next++;
          const c = args.contacts[index]!;
          const result = results[index]!;
          try {
            const r = await deps.authkey.addContact({
              listName: args.list_name,
              source: args.source,
              mobile: c.mobile,
              countryCode: c.country_code ?? args.country_code,
              fields: c.fields,
            });
            result.status = "added";
            result.message = r.message;
          } catch (error) {
            const known = error instanceof AppError;
            result.message = known ? error.publicMessage : "Unexpected error.";
            result.status = known && isDefiniteFailure(error) ? "failed" : "unknown";
            if (known && error.code === "UNAUTHORIZED") keyRefused = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, args.contacts.length) }, worker));

      const count = (s: z.infer<typeof BulkResult>["status"]) => results.filter((r) => r.status === s).length;
      const out: z.infer<typeof BulkOutput> = {
        list_name: args.list_name,
        source: args.source,
        total: results.length,
        added: count("added"),
        failed: count("failed"),
        unknown: count("unknown"),
        skipped: count("skipped"),
        results,
      };
      deps.logger.info("contacts_added", {
        listName: args.list_name,
        total: out.total,
        added: out.added,
        failed: out.failed,
        unknown: out.unknown,
        skipped: out.skipped,
      });

      const lines = [
        `Authkey list "${args.list_name}": ${out.added} of ${out.total} contact(s) added` +
          (out.failed ? `, ${out.failed} failed` : "") +
          (out.unknown ? `, ${out.unknown} unknown (MAY have been added; check the dashboard before retrying)` : "") +
          (out.skipped ? `, ${out.skipped} skipped` : "") +
          ".",
        ...results.filter((r) => r.status !== "added").map((r) => `- #${r.index} ${r.recipient}: ${r.status}: ${r.message}`),
      ];
      // Partial success is still a result; only a total failure is an error.
      return { ...toolSuccess(lines.join("\n"), out), ...(out.added === 0 ? { isError: true } : {}) };
    },
  );
}

/** Authkey answered and refused, so nothing was added and a retry is safe. */
function isDefiniteFailure(error: AppError): boolean {
  if (error.code === "UNAUTHORIZED" || error.code === "VALIDATION_ERROR") return true;
  return error.code === "UPSTREAM_ERROR" && error.publicMessage.startsWith("Authkey did not add");
}
