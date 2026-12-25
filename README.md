# authkey-mcp

Model Context Protocol (MCP) server for [Authkey](https://authkey.io): lets MCP-compatible AI clients (ChatGPT, Claude and others) use a customer's Authkey account for SMS, WhatsApp, Email, Voice and RCS.

One server serves every client. There is no per-platform backend.

> **Status: Phase 3 of 10.** Tools: `get_server_status`, the account tools (`check_balance`, `get_account_info`, `validate_authkey_credentials`) and OTP/2FA (`send_otp`, `verify_otp`). Default is **mock** mode (nothing is sent); `AUTHKEY_MODE=live` calls the real Authkey API for one account. OAuth and multi-customer support come in Phase 7.

## Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js ≥ 20 (developed on 24), TypeScript, ESM |
| MCP | Official TypeScript SDK **v2** (`@modelcontextprotocol/server` 2.6, MCP spec 2026-07-28, with stateless fallback for 2025-era clients) |
| HTTP | Express 5 via `@modelcontextprotocol/express` + `@modelcontextprotocol/node` |
| Validation | Zod 4 |
| Tests | Vitest, with the official MCP client over in-memory, HTTP and STDIO transports |

## Layout

```
src/
  index.ts                  Entry point: picks transport, graceful shutdown
  config/env.ts             Zod-validated environment, server identity
  mcp/
    server.ts               McpServer factory (all tools/resources/prompts registered here)
    tools/system.tools.ts   get_server_status
    tools/account.tools.ts  check_balance
    tools/result.ts         Shared success/error result helpers for all tools
  services/
    authkey.service.ts      AuthkeyApi interface + response parsers (shared by mock and live clients)
    authkey.mock.ts         Mock AuthkeyApi returning documented response shapes
    transports/http.ts      Streamable HTTP (Express): /mcp, /health, host/origin checks, access log
    transports/stdio.ts     STDIO for local development
  utils/logger.ts           JSON logs to stderr with secret redaction
  utils/errors.ts           AppError + client-safe error mapping
tests/                      Vitest suites
scripts/test.mjs            Vitest launcher (fixes a Windows drive-letter-case bug; see Troubleshooting)
```

The server is **stateless**: a fresh `McpServer` is built per HTTP request from the factory, so replicas need no sticky sessions. Later phases pass the authenticated customer into that factory.

## Setup

```bash
npm install
cp .env.example .env      # optional; defaults work for local use
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev:http` | HTTP server with reload at `http://127.0.0.1:3000/mcp` |
| `npm run dev:stdio` | STDIO server (for Inspector or desktop clients) |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled HTTP server |
| `npm run start:stdio` | Run compiled STDIO server |
| `npm run typecheck` | Type-check only |
| `npm test` | Run all tests |
| `npm run inspector` | Launch MCP Inspector UI |

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `MCP_TRANSPORT` | `stdio` | Used when no `--transport` flag is given |
| `HTTP_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in containers) |
| `HTTP_PORT` | `3000` | Listen port |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:3000` | Public origin; production `https://mcp.authkey.io` |
| `ALLOWED_HOSTS` | (empty) | Extra accepted `Host` hostnames, comma-separated |
| `ALLOWED_ORIGINS` | (empty) | Extra accepted browser `Origin` hostnames |
| `HTTP_JSON_LIMIT` | `1mb` | Max JSON body size |

Invalid values stop the server at startup with a message naming the variable.

## HTTP endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/mcp` | MCP Streamable HTTP endpoint |
| `GET` | `/health` | Liveness: `{"status":"ok","server":"authkey-mcp","version":"1.0.0"}` |

Requests whose `Host` is not the `PUBLIC_BASE_URL` host, a localhost name or listed in `ALLOWED_HOSTS` get `403` (DNS-rebinding protection). The same applies to browser `Origin` headers.

## Tools

### `get_server_status`

Checks the server is reachable. Read-only, no cost, needs no Authkey account.

- **Input:** `{}`
- **Output:**
  ```json
  { "server": "authkey-mcp", "version": "1.0.0", "status": "ok", "transport": "stdio | http", "timestamp": "ISO 8601" }
  ```

### `check_balance`

Returns the connected account's available balance. Read-only, no cost.

- **Input:** `{}`
- **Output:** `{ "balance": number, "currency": string }`
- **Upstream:** `POST https://authkey.io/restapi/getbalance.php?authkey=…` (documented response `{ "success": true, "currency": "INR", "balance": 180.426684, "email": "…" }`).
- **Errors:** returned as `isError: true` with a safe message and code, e.g. `Authkey did not accept the account credentials. (code: UNAUTHORIZED)`. Internal details are logged only.

> Authkey documents only one account endpoint (`getbalance.php`). `get_account_info` and `validate_authkey_credentials` are built on it; there is no separate profile or credential-check API.

### `get_account_info`

- **Input:** `{}`
- **Output:** `{ "email"?: string, "balance": number, "currency": string }`. The email is omitted if Authkey does not report it.

### `validate_authkey_credentials`

- **Input:** `{}`
- **Output:** `{ "valid": boolean, "message": string }`
- `valid: false` when Authkey rejects the key (HTTP 401/403 or `success: false`). If Authkey can't be reached, the tool returns an error instead, because validity is unknown.

### `send_otp`

Sends a one-time password via Authkey 2FA. Authkey generates the code and puts it in the template's `{#2fa#}` variable. **Sends a real message and is charged** (in live mode).

- **Input:** `channel` (`sms` | `whatsapp` | `voice` | `email`), `template_id` (SID / WID / VID / MID), and either `mobile` + `country_code` (digits only, no `+`) or `email` for the email channel.
- **Output:** `{ "status": "submitted", "log_id": string, "channel": string, "recipient": "masked", "message": string }`. `submitted` means Authkey accepted it, not that it was delivered.
- **Upstream:** `GET https://api.authkey.io/request?authkey&mobile&country_code&sid|wid|vid` or `?authkey&email&mid`.

### `verify_otp`

Checks the code the user entered.

- **Input:** `channel`, `otp`, `log_id` (from `send_otp`)
- **Output:** `{ "valid": boolean, "message": string }`, e.g. `false` / `"OTP expired."` (OTPs last 5 minutes)
- **Upstream:** `GET https://console.authkey.io/api/2fa_verify.php?authkey&channel&otp&logid`

### `get_templates`

Lists the account's templates for one channel. Read-only and free.

- **Input:** `channel` (`whatsapp` | `sms` | `email` | `voice` | `rcs`, required), `search` (optional, matches name or ID), `limit` (1–200, default 50), `include_body` (default `true`).
- **Output:** `{ "channel", "total", "returned", "templates": [{ "id", "name", "body"?, "variables": string[], "sender_id"?, "sender_name"?, "status"?, "language"?, "category"? }] }`.
  - `id` is what to pass as the template ID when sending (WID / SID / MID / VID). For **RCS** it is the template **name**, and `sender_id` is the sender it must be sent from; each name + sender pair is listed once.
  - `variables` are the placeholders found in the body (`{{1}}`, `{#name#}`).
- **Upstream:** `POST https://console.authkey.io/restapi/getAllTemplate.php`, body `{ "channel": "<channel>" }`, header `Authorization: Basic <authkey>`. Authkey documents no response example; parsing follows the production Zendesk integration (list under `data` / `templates` / `results`, fields `wid`/`sid`/`mid`/`vid`, `temp_name`, `temp_body`, `sender_id`).

  - In this list, template text longer than 600 characters is cut short; `get_template` returns it in full.

### `get_template`

Shows **one** template by channel and ID: its full text, the values it needs and which tool sends it. Optionally previews the filled-in message. Read-only and free; sends nothing.

- **Input:** `channel` (required), `template_id` (required; WID / SID / MID / VID, or the template **name** for RCS), `sender_id` (RCS only, when one name exists for several senders), `values` (optional preview values: by variable name, e.g. `{ "name": "Asha" }`, or for WhatsApp by position, e.g. `{ "1": "Asha", "2": "ORD-7" }`).
- **Output:** the `get_templates` fields (`id`, `name`, `body`, `variables`, `sender_id`, `status`...) plus `channel`, `required_values` (names the user must give; for WhatsApp the positions `1`, `2`...), `auto_filled` (e.g. `2fa`, or `username` for email), `text_known` (false when Authkey returned no template text), `how_to_send` (tool and parameters), `preview`? and `preview_problem`? (what sending these values would be refused for).
- **Errors:** `NOT_FOUND` when the account has no such template.

### Sending messages: shared rules

`send_sms`, `send_whatsapp_template`, `send_whatsapp`, `send_email`, `send_voice`, `send_flash_call` and `send_rcs` send to **one** recipient, are **charged**, and are marked `destructiveHint: true` so clients ask the user before running them.

- **Template check (every template send):** before anything is sent, the template is looked up in the account's own template list, and the values are matched against its placeholders: `{#name#}` (SMS, voice, email), `{{1}}` (WhatsApp) and `[name]` (RCS). Values are always keyed by the bare name, without brackets. The send is refused, with nothing sent and nothing charged, when:
  - the template ID (or RCS name/sender) is not in the account;
  - its status says it is rejected, pending, paused or disabled (unknown or numeric statuses are not blocked);
  - a variable is missing or empty, or a given name is not in the template (names must match exactly);
  - the number of WhatsApp `body_values` differs from the template's `{{n}}` count;
  - it is an OTP template (`{#2fa#}`): use `send_otp`, which generates the code.
  If Authkey returns a template without its text, only its existence is checked. This adds one `getAllTemplate.php` call per send.
- **Output (all sends):** `{ "status": "submitted", "log_id"?: string, "channel": string, "recipient": "masked", "message": string, "template"?: "name (id)", "preview"?: string }`. `preview` is the template text with the values filled in, as worked out by this server; Authkey's final text may differ slightly. `submitted` means Authkey accepted it, **not** that it was delivered. Authkey documents no status API for these channels, so delivery cannot be checked from here.
- **Duplicate guard:** an identical send (same tool, recipient, template and content) to the same account within 2 minutes is refused unless `confirm_duplicate: true` is passed. If Authkey clearly refused a send, a retry is allowed; if the outcome is unknown (timeout, unrecognised response), the retry is blocked so it cannot charge twice. The guard is in memory, per server process.
- **Unrecognised responses:** `requestjson.php` and `convjson.php` have no documented response, so success is detected from a `LogID` or success/submitted markers, and failure from `success:false`, `status:"error"` or error words. Anything else is returned as an error saying the message **may** have been sent.
- **Logs:** masked recipient, template ID and variable *names* only; never message text, variable values or the key.

### `send_sms`

Sends an approved (DLT, for India) SMS template.

- **Input:** `mobile`, `country_code`, `template_id` (SID), `variables` (object, keyed by the name inside each `{#...#}` placeholder: template `Dear {#var1#}` → `{ "var1": "Asha" }`; every placeholder needs a value; up to 20, values up to 500 chars; names that would override request params such as `authkey`, `mobile`, `sid`, `fb1` are rejected), `confirm_duplicate`.
- **Upstream:** `GET https://api.authkey.io/request?authkey&mobile&country_code&sid&<variable>=<value>`.

### `send_whatsapp_template`

Sends an approved WhatsApp template; works outside the 24-hour window.

- **Input:** `mobile`, `country_code`, `template_id` (WID), `body_values` (array; first fills `{{1}}`), `header_media_url` (https, media templates only), `header_file_name` (document headers), `confirm_duplicate`.
- **Upstream:** `POST https://authkey.io/restapi/requestjson.php`, header `Authorization: Basic <authkey>`, body `{ country_code, mobile, wid, type: "text" | "media", bodyValues: { "1": ... }, headerValues: { headerData, headerFileName } }`.

### `send_whatsapp`

Free-form WhatsApp message; WhatsApp delivers these only within 24 hours of the customer's last message.

- **Input:** `mobile`, `country_code`, `brand_number` (the account's WhatsApp business number, with country code), `message_type` (`text` | `image` | `document` | `video` | `audio` | `location`), then `text`, or `media_url` (+ `caption`), or `latitude` + `longitude` (+ `location_name`, `address`); `confirm_duplicate`.
- **Upstream:** `POST https://console.authkey.io/restapi/convjson.php`, header `Authorization: Basic <authkey>`, body `{ mobile: "<cc><number>", brand_number, message_type, message | media_url, caption | latitude, longitude, name, address }`.

### `send_email`

Sends an approved email template; subject and body come from the template (Authkey has no free-form email API).

- **Input:** `email`, `template_id` (MID), `name` (optional; Authkey's `username`, defaults to the part before `@`), `variables` (keyed by template variable name; `{#username#}` is filled from `name`; `email`, `mid`, `username`, `authkey` are refused), `confirm_duplicate`.
- **Upstream:** `POST https://authkey.io/restapi/requestjson.php`, header `Authorization: Basic <authkey>`, body `{ ...variables, email, mid, username }`.

### `send_voice`

Automated voice call: approved template **or** text-to-speech (exactly one).

- **Input:** `mobile`, `country_code`, then `template_id` (VID) + optional `variables`, **or** `text` (up to 1000 chars); `confirm_duplicate`.
- **Upstream:** template: `GET https://api.authkey.io/request?authkey&mobile&country_code&vid&<variable>=<value>`. TTS: `POST https://authkey.io/restapi/requestjson.php` body `{ country_code, mobile, voice }`, Basic auth.

### `send_flash_call` / `get_flash_call_status`

Flash (missed) call for verification, and its status: the only status API Authkey documents.

- **send_flash_call input:** `mobile` (Authkey's API takes no country code), `confirm_duplicate`. Output as other sends; keep `log_id`.
- **get_flash_call_status input:** `log_id`. **Output:** `{ log_id, status, recipient?, caller_id?, call_start_time?, call_end_time? }`; `status` is passed through as Authkey reports it (docs show only `Submitted`). Read-only.
- **Upstream:** `GET https://console.authkey.io/restapi/flashcall.php?authkey&mobile` and `.../flashcall_status.php?authkey&logid`.

### `send_rcs`

Sends an approved RCS template to one number.

RCS templates mark their variables with square brackets. For `Hello [name], order [order_id]`, pass `variables: { "name": "Asha", "order_id": "ORD-7" }`; they are sent as `param: { "name": "Asha", "order_id": "ORD-7" }`.

- **Input:** `mobile`, `country_code`, `template_name` (the `id` from `get_templates`, channel `rcs`), `sender_id` (optional: if omitted, looked up from the template list; if given, checked against it; if the name exists for several senders the tool asks you to choose), `variables`, `confirm_duplicate`.
- **Upstream:** `POST https://console.authkey.io/restapi/bulkrcs_json.php`, body `{ version: "1.0", authkey, encrpt: "0", template_id: <name>, country_code, is_unicode: 0, sender, messages: [{ dest: [mobile], param: variables }] }`. This endpoint takes the key **in the body** (documented with no auth header); the body is never logged.

### `add_contact`

Adds one contact to a contact list. Not charged, but it changes the account's data, so the client confirms first.

- **Input:** `list_name` (letters only: no spaces, numbers or special characters), `mobile`, `country_code`, `source` (where the contact came from, e.g. `Zoho`; default `MCP`), `fields` (extra columns, e.g. `{ "name": "Asha", "email": "asha@example.com", "platform": "Shopify" }`; up to 20; `authkey`, `list_name`, `source`, `country_code`, `mobile` are refused).
- **Output:** `{ "status": "added", "list_name", "source", "recipient": "masked", "fields": [names], "message" }`.
- **Upstream:** `POST https://console.authkey.io/restapi/addlistdata.php`, body `{ ...fields, authkey, list_name, source, country_code, mobile }`, key in the body (no auth header, as documented); never logged. Authkey documents no response, so success and failure are read from `success` / `status` / the message, and anything unclear is reported as "MAY have been added".

### `add_contacts`

Adds up to 100 contacts to one list, using the same endpoint once per contact (4 at a time).

- **Input:** `list_name`, `source`, `country_code` (default for all), `contacts` (1–100 of `{ mobile, country_code?, fields? }`; duplicate numbers are refused), `confirmed` (must be `true`, set only after the user has seen the list and the contacts).
- **Output:** `{ list_name, source, total, added, failed, unknown, skipped, results: [{ index, recipient, status, message }] }`. `failed` means Authkey refused it; `unknown` means it MAY have been added; `skipped` means it was not attempted because the key was refused. The result is an error only when nothing was added.

Authkey documents no API to list contact lists or read contacts back, so `get_contact_lists` and `get_contacts` are not built.

Not built, because Authkey documents no endpoint for them: delivery status and history for SMS, WhatsApp, email, voice calls and RCS. Bulk sending (documented) is planned behind an explicit confirmation step.

## Live mode (real Authkey calls)

By default (`AUTHKEY_MODE=mock`) nothing is sent. To test with your Authkey account, create `.env` (it is git-ignored):

```
AUTHKEY_MODE=live
AUTHKEY_API_KEY=your-authkey-from-the-dashboard
```

The npm `start`/`dev` scripts load `.env` automatically. The key is never logged. Live mode serves a single account until OAuth (Phase 7). Automated tests always use mocks.

## Testing

```bash
npm test
```

Covers: server identity, tool discovery and schemas, structured output, unknown tools, HTTP health, 404s, Host/Origin rejection, MCP over HTTP, MCP over a spawned STDIO process, log redaction, error masking and env validation.

Manual check with MCP Inspector:

```bash
npm run build
npx @modelcontextprotocol/inspector --cli node dist/index.js --transport=stdio --method tools/list
```

## Docker

```bash
docker build -t authkey-mcp .
docker run --rm -p 3000:3000 -e PUBLIC_BASE_URL=http://localhost:3000 authkey-mcp
```

The container serves HTTP only. HTTPS terminates at the load balancer or reverse proxy in front of it.

## Troubleshooting

- **Every test suite fails with `Cannot read properties of undefined (reading 'config')` on Windows.** The shell's working directory has a lowercase drive letter (`d:\…`), which makes Vitest load twice. Run tests through `npm test`, which normalizes the path. Calling `npx vitest` directly skips that fix.
- **`403` from `/mcp` or `/health`.** The request's `Host` (or browser `Origin`) is not allowed. Set `PUBLIC_BASE_URL` to the public origin, or add the hostname to `ALLOWED_HOSTS` / `ALLOWED_ORIGINS`.
- **STDIO client shows garbage or disconnects.** Something wrote to stdout. All logging must go through `utils/logger.ts`, which writes to stderr.

## Roadmap

1. ✅ Project initialization and basic MCP server
2. ✅ First working tool using mock data (`check_balance`)
3. ✅ Real Authkey account APIs (plus OTP/2FA)
4. ✅ SMS and WhatsApp (`get_templates`, `send_sms`, `send_whatsapp_template`, `send_whatsapp`)
5. ✅ Email, Voice and RCS (`send_email`, `send_voice`, `send_flash_call`, `get_flash_call_status`, `send_rcs`)
6. ✅ Contacts (`add_contact`, `add_contacts`) and `get_template`. History, delivery reports and contact listing: no Authkey API exists.
7. OAuth 2.1 and multi-customer authentication (MongoDB)
8. Resources and prompts
9. Testing and security hardening
10. Deployment and ChatGPT / Claude compatibility

ChatGPT and Claude connection instructions will be added once those flows are tested (Phase 10).
