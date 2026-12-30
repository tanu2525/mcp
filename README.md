# authkey-mcp

Model Context Protocol (MCP) server for [Authkey](https://authkey.io): lets MCP-compatible AI clients (ChatGPT, Claude and others) use a customer's Authkey account for SMS, WhatsApp, Email, Voice and RCS.

One server serves every client. There is no per-platform backend.

> **Status: Phase 9 of 10.** 21 tools, 3 read-only resources and 5 prompts across account, OTP, templates, SMS, WhatsApp, email, voice, RCS and contacts. Over HTTP, each customer connects their own Authkey account with OAuth 2.1 (`AUTH_MODE=oauth`); STDIO and local HTTP can use one account from `.env`. Default is **mock** mode (nothing is sent); `AUTHKEY_MODE=live` calls the real Authkey API.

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
  index.ts                    Entry point: transport, auth mode, graceful shutdown
  config/env.ts               Zod-validated environment, server identity
  auth/
    oauth.server.ts           OAuth 2.1 authorization server: discovery, /register, /authorize, /token, /revoke, /disconnect
    middleware.ts             /mcp protection: bearer token (MCP SDK) + per-tool scope check (403 insufficient_scope)
    token.service.ts          Opaque access/refresh tokens (hashed at rest), rotation, replay detection, audience binding
    clients.ts                Client ID Metadata Documents (with SSRF guard) and dynamic client registration
    scopes.ts                 authkey:read / authkey:send / authkey:contacts, and which tool needs which
    crypto.ts                 AES-256-GCM for stored Authkey keys, token hashing, PKCE
    store.ts / mongo.store.ts Storage interface: in-memory (dev/tests) and MongoDB (production)
    pages.ts                  Sign-in/consent and disconnect pages (no scripts, escaped, strict CSP)
    rate-limit.ts             Per-IP limits on sign-in, registration and token endpoints
    setup.ts                  Builds the OAuth layer from the environment
  mcp/
    server.ts                 McpServer factory: registers every tool; enforces token scopes in OAuth mode
    tools/*.tools.ts          One file per area (account, otp, templates, sms, whatsapp, email, voice, rcs, contacts, connection)
    tools/send-guard.ts       Shared send rules: duplicate guard, "submitted" output
    tools/template-check.ts   Template lookup and variable checks before sending
    resources/                Read-only resources: balance, profile, templates per channel
    prompts/                  Reusable prompts (notification, campaign, order confirmation, failures, follow-up)
    transports/http.ts        Streamable HTTP (Express): /mcp, /health, OAuth routes, host/origin checks, access log
    transports/stdio.ts       STDIO for local development
  services/
    authkey.service.ts        AuthkeyApi interface + response parsers (shared by mock and live clients)
    authkey.live.ts           Real Authkey HTTP client (one per customer key)
    authkey.mock.ts           Mock AuthkeyApi returning documented response shapes
    customer.service.ts       Connect / disconnect customers; Authkey client per customer
  utils/                      Logger (redacts secrets), errors, validation
tests/                        Vitest suites
scripts/test.mjs              Vitest launcher (fixes a Windows drive-letter-case bug; see Troubleshooting)
```

The server is **stateless**: a fresh `McpServer` is built per HTTP request. In OAuth mode it is built for the customer the access token belongs to, with only that customer's Authkey client, so one customer can never reach another's account. Replicas need no sticky sessions (OAuth state lives in MongoDB).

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
| `TRUST_PROXY` | `0` | Number of reverse proxies in front (so rate limits see the real client IP) |
| `AUTHKEY_MODE` | `mock` | `mock` (nothing sent) or `live` (real Authkey API, real charges) |
| `AUTHKEY_API_KEY` | (empty) | Single-account key for STDIO and `AUTH_MODE=none`. Never logged |
| `AUTHKEY_CONSOLE_USER_ID`, `AUTHKEY_CONSOLE_TOKEN` | (empty) | Console login of the `AUTHKEY_API_KEY` account, for `get_message_report` only. Used only for that account, also with `AUTH_MODE=oauth`. Never logged |
| `AUTHKEY_TIMEOUT_MS` | `10000` | Timeout for Authkey calls |
| `AUTH_MODE` | `none` | `none`: one account from `AUTHKEY_API_KEY`, no login (development only). `oauth`: every customer connects their own account. **Must be `oauth` in production** |
| `AUTH_STORE` | `memory` | `memory` (lost on restart) or `mongo`. **Must be `mongo` in production** |
| `MONGODB_URI` | (empty) | Required with `AUTH_STORE=mongo` |
| `MONGODB_DB` | `authkey_mcp` | Database name |
| `CREDENTIALS_ENCRYPTION_KEY` | (empty) | 32 random bytes, base64. Encrypts stored Authkey keys. Required with `AUTH_MODE=oauth`. Keep it in a secrets manager, never in the database. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| `ACCESS_TOKEN_TTL_SECONDS` | `3600` | Access token lifetime |
| `REFRESH_TOKEN_TTL_SECONDS` | `2592000` | Refresh token lifetime (30 days) |
| `MCP_REQUESTS_PER_MINUTE` | `120` | MCP requests per minute per customer (per client IP without OAuth); over it: `429` + `Retry-After` |
| `SEND_LIMIT_PER_MINUTE` | `30` | Charged sends (all `send_*` tools and `send_otp`) per minute per account |
| `SEND_LIMIT_PER_DAY` | `1000` | Charged sends per UTC day per account |

Invalid values stop the server at startup with a message naming the variable. With `NODE_ENV=production` the server also refuses to start unless `AUTH_MODE=oauth`, `AUTH_STORE=mongo` and `PUBLIC_BASE_URL` is `https://`.

## HTTP endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/mcp` | MCP Streamable HTTP endpoint (needs a bearer token in OAuth mode) |
| `GET` | `/health` | Liveness: `{"status":"ok","server":"authkey-mcp","version":"1.0.0"}` |
| `GET` | `/.well-known/oauth-protected-resource[/mcp]` | OAuth mode: RFC 9728 resource metadata |
| `GET` | `/.well-known/oauth-authorization-server` | OAuth mode: RFC 8414 server metadata |
| `POST` | `/register` | OAuth mode: dynamic client registration (RFC 7591) |
| `GET`/`POST` | `/authorize` | OAuth mode: sign-in and consent page |
| `POST` | `/token` | OAuth mode: authorization code and refresh token grants |
| `POST` | `/revoke` | OAuth mode: token revocation (RFC 7009) |
| `GET`/`POST` | `/disconnect` | OAuth mode: delete your stored key and sign out every app |

Requests whose `Host` is not the `PUBLIC_BASE_URL` host, a localhost name or listed in `ALLOWED_HOSTS` get `403` (DNS-rebinding protection). The same applies to browser `Origin` headers.

## Authentication (OAuth 2.1)

Authkey has no OAuth of its own, so this server is the authorization server for its own MCP endpoint (MCP authorization spec 2026-07-28). Authkey's existing login is not changed.

**How a customer connects**

1. They add `https://mcp.authkey.io/mcp` to their AI app (Claude, ChatGPT...).
2. The app calls `/mcp`, gets `401` with `WWW-Authenticate: Bearer resource_metadata=...`, and reads the two discovery documents.
3. The app identifies itself: with a **Client ID Metadata Document** (an https URL as `client_id`; preferred by the spec and by ChatGPT) or through **dynamic registration** (`POST /register`).
4. The browser opens `/authorize`. The page shows which app is asking, where it will return to, and the permissions. The customer enters their **Authkey account email and API key**.
5. The server checks the key with Authkey (`getbalance.php` must report that email; the same check as the Zendesk integration), stores the key **encrypted** (AES-256-GCM, key from `CREDENTIALS_ENCRYPTION_KEY`, bound to the account), and redirects back with a one-time code plus `state` and `iss`.
6. The app exchanges the code (PKCE S256 verified) for an access token (1 hour) and a refresh token (30 days, single-use, rotated).
7. Every `/mcp` request carries the access token. The server finds the customer and serves the request with **that customer's** Authkey key. The AI app never sees the key.

**Rules enforced**

- PKCE `S256` only; redirect URIs must match exactly and be https (or http on localhost).
- `resource` must be this server's `/mcp` URL; tokens are bound to it and refused elsewhere.
- Codes are single-use and expire in 5 minutes; a replayed code revokes the tokens it issued.
- A replayed (already rotated) refresh token revokes the whole grant. A refresh can narrow scopes, never widen them.
- Codes and tokens are stored only as SHA-256 hashes; client secrets too.
- 5 wrong sign-ins end the attempt; sign-in, registration and token endpoints are rate-limited per IP.
- Sign-in pages: no scripts, all values escaped, `frame-ancestors 'none'`, `no-store`.
- Client ID Metadata Documents are fetched only over https, from public IP addresses, without redirects, up to 16 KB, and cached 5 minutes to 24 hours.

**Scopes**

| Scope | Allows |
|---|---|
| `authkey:read` | `check_balance`, `get_account_info`, `validate_authkey_credentials`, `get_templates`, `get_template`, `get_flash_call_status`, `get_message_report` |
| `authkey:send` | every `send_*` tool, `create_whatsapp_campaign`, `create_sms_campaign`, `send_otp`, `verify_otp` |
| `authkey:contacts` | `add_contact`, `add_contacts` |

The customer can untick permissions on the consent page. Calling a tool outside the granted scopes returns `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`, so the app can ask for more; tool handlers check again on their own.

**Disconnecting**

- In the AI app: ask it to disconnect Authkey (`disconnect_authkey` tool), or remove the connector (the app may call `/revoke`). This signs out **that app only**.
- On the web: `/disconnect`, with the account email and API key. This deletes the stored key and revokes every token of that customer, in every app.

Signing in again with a **different** API key for the same account replaces the stored key and signs out every app connected with the old one.

## Security

| Area | What the server does |
|---|---|
| Credentials | Authkey keys are encrypted with AES-256-GCM (key from `CREDENTIALS_ENCRYPTION_KEY`, never in the database). AI apps only get this server's opaque tokens, stored as SHA-256 hashes. Keys, tokens, codes and secrets are redacted from logs and never returned by tools. |
| Isolation | Every MCP request is served with the Authkey account of the token's customer only. Tokens are bound to the `/mcp` resource; scopes are checked at HTTP level (403 step-up) and again in each tool. |
| OAuth | PKCE S256 required; codes single-use (replay revokes the grant); refresh tokens rotate (replay revokes the grant); exact redirect URI match; malformed authorization requests get an error page, never a redirect (no open redirect); sign-in page marks the app name as unverified and shows the redirect host; 5 failed sign-ins end the attempt. |
| Client metadata documents | Fetched only from https on the default port, with the DNS answer checked at connect time (no rebinding window); private, loopback, link-local, metadata and IPv4-in-IPv6 addresses refused; 5 s timeout, 16 KB cap, no redirects. |
| Rate limits | Stored in MongoDB (`rate_limits`), so they hold across instances and restarts. Per client IP: sign-in 30 / 15 min, registration 300 / h, token and revoke 1200 / min. Per customer: `MCP_REQUESTS_PER_MINUTE`. Keys are hashed before storage. Set `TRUST_PROXY` behind a load balancer, or every visitor shares its IP. |
| Charged sends | Duplicate guard and send limits are stored in MongoDB (`send_guard`, `rate_limits`) per customer, so they also hold across instances. Limits: `SEND_LIMIT_PER_MINUTE`, `SEND_LIMIT_PER_DAY`. |
| HTTP | Host and Origin checks (DNS rebinding); `nosniff`, `no-store`, `no-referrer` and HSTS (https) on every response; strict CSP and no framing on HTML pages; JSON body limit; slow-request timeouts. |
| Logging | One structured line per request (method, path, status, duration, customer ID). Refused requests (403, 429) are logged as `http_request_refused` with the client IP. Query strings and bodies are never logged. Unhandled errors are logged; an uncaught exception shuts the process down for a clean restart. |
| Safe defaults | Production refuses `AUTH_MODE=none`, `AUTH_STORE=memory`, mock mode, http `PUBLIC_BASE_URL` and a missing encryption key. `AUTH_MODE=none` only listens on loopback. |

**Known limits:** the Authkey API takes the key as a URL query parameter on several endpoints, so it can appear in Authkey's own access logs (not ours). A customer is identified by the email Authkey reports for the key; Authkey allows one account per email, so this is unique.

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
- **Duplicate guard:** an identical send (same tool, recipient, template and content) to the same account within 2 minutes is refused unless `confirm_duplicate: true` is passed. If Authkey clearly refused a send, a retry is allowed; if the outcome is unknown (timeout, unrecognised response), the retry is blocked so it cannot charge twice. In OAuth mode it is stored in MongoDB per customer, so it also holds across server instances.
- **Send limits:** at most `SEND_LIMIT_PER_MINUTE` (30) and `SEND_LIMIT_PER_DAY` (1000) charged sends per account, `send_otp` included. Over the limit the tool says so and sends nothing.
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

### `disconnect_authkey`

OAuth mode only. Signs out the AI app that calls it (revokes its tokens). Other apps and the stored key are not touched, because any token, whatever its permissions, can reach this tool. Removing the account from every app is done on the `/disconnect` page.

- **Input:** `confirmed` (must be `true`, after the user confirms).
- **Output:** `{ "status": "disconnected", "disconnect_all_url": "https://…/disconnect" }`.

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

### `create_whatsapp_campaign` / `create_sms_campaign`

Send one approved template to 1-200 numbers in one request, starting immediately. Each recipient is one charged message and uses one unit of the daily send limit. They use Authkey's documented bulk APIs with the account's API key, so they work for every connected customer. Every recipient's values are checked against the template first; one wrong value and nothing is sent.

- **WhatsApp input:** `template_id` (WID), `country_code`, `recipients` (`{ mobile, body_values? }`), `header_media_url`, `header_file_name`, `confirmed` (must be `true`), `confirm_duplicate`.
- **WhatsApp upstream:** `POST https://console.authkey.io/restapi/requestjson_v2.0.php`, header `Authorization: Basic <authkey>`, body `{ version: "2.0", country_code, wid, type, data: [{ mobile, bodyValues, headerValues }] }` (up to 200 recipients).
- **SMS input:** `template_id` (SID), `sender_id`, `entity_id` (DLT entity ID), `dlt_template_id`, `country_code`, `recipients` (`{ mobile, variables? }`), `confirmed`, `confirm_duplicate`.
- **SMS upstream:** `POST https://console.authkey.io/restapi/bulksms_json.php`, key in the body, `{ version: "1.0", authkey, encrpt: "0", pe_id, template_id, country_code, is_unicode, sender, messages: [{ dest: [mobile], text }] }`. `text` is the final text with the values filled in. `is_unicode: 1` for non-ASCII text is an assumption (the docs only show 0).
- **Output:** as other sends. Source: [Authkey Postman collection](https://documenter.getpostman.com/view/28006064/2sAYXCje4N).

### `get_message_report`

Account-wide message counts for a date range. Uses the console's own endpoints, which take the console `user_id` and `token` (in the body) instead of the API key. It works only for the account in `AUTHKEY_API_KEY`, with `AUTHKEY_CONSOLE_USER_ID` and `AUTHKEY_CONSOLE_TOKEN` set; other customers get a "not set up" error.

- **Input:** `channel` (`whatsapp` | `sms` | `rcs`), `date_from`, `date_to`. **Output:** `totals` and/or `rows`.
- **Upstream:** `POST https://console.authkey.io/api/whatsapp_report.php` or `sms_report.php` (`method: "summary"`), or `POST https://napi.authkey.io/api/v1/rcsCampReport` (`method: "campaign_report"`).

Not built, because no endpoint is known: delivery status of one message, and reports for email and voice calls.

## Resources

Read-only data of the connected account, as JSON (`application/json`). They need the `authkey:read` scope; reading one without it returns `403 insufficient_scope`.

| URI | Contents |
|---|---|
| `authkey://account/balance` | `{ balance, currency }` |
| `authkey://account/profile` | `{ email, balance, currency }` (everything Authkey reports for the account) |
| `authkey://templates/{channel}` | `channel` = `whatsapp`, `sms`, `email`, `voice` or `rcs`. `{ channel, total, returned, templates: [{ id, name, body?, variables, required_values, otp_template?, sender_id?, sender_name?, status? }] }`. Up to 200 templates; text over 1000 characters is cut (use `get_template` for the full text). |

Not offered: message history (no Authkey API). For report totals use the `get_message_report` tool.

## Prompts

Reusable step-by-step flows. Each tells the model which tools to use, in order, and repeats the rules: confirm before any charged send, use only recipients the user gave, report "submitted" (not "delivered").

| Prompt | Arguments | What it does |
|---|---|---|
| `send_customer_notification` | `channel`, `recipient`, `purpose` | Finds a fitting approved template, fills it, previews, confirms, sends with the channel's send tool |
| `create_whatsapp_campaign` | `goal`, `recipients` (comma/newline list, max 50, duplicates removed), `template_id`? | Picks a template, checks numbers and balance, confirms the whole numbered list, sends one by one (stops after 3 failures in a row), reports a per-recipient table |
| `send_order_confirmation` | `customer_name`, `order_id`, `recipient`, `channel`? (default `whatsapp`), `order_details`? | Finds the order-confirmation template, maps the values, confirms, sends |
| `analyze_delivery_failures` | `channel`?, `failure_details`? | Checks credentials, balance, template status and variables, number format and pasted errors. States that Authkey has no delivery-report API |
| `prepare_customer_followup` | `customer_name`, `context`, `channel`?, `recipient`? | Drafts a follow-up with an approved template; sends only after the user says yes |

## Live mode (real Authkey calls)

By default (`AUTHKEY_MODE=mock`) nothing is sent. To test with your Authkey account, create `.env` (it is git-ignored):

```
AUTHKEY_MODE=live
AUTHKEY_API_KEY=your-authkey-from-the-dashboard
```

The npm `start`/`dev` scripts load `.env` automatically. The key is never logged. This single-account setup is for STDIO (Claude Desktop) and local HTTP. For many customers use `AUTH_MODE=oauth` (below). Automated tests always use mocks.

**Try OAuth locally** (memory store, mock Authkey, nothing sent):

```
AUTH_MODE=oauth
CREDENTIALS_ENCRYPTION_KEY=<output of the generate command above>
```

Run `npm run dev:http`, connect MCP Inspector (`npm run inspector`, transport Streamable HTTP, URL `http://127.0.0.1:3000/mcp`) and follow its OAuth flow. On the sign-in page use email `demo@example.com` and any key of 8+ characters (the mock account). With `AUTHKEY_MODE=live` you sign in with your real Authkey email and key.

## Testing

```bash
npm test
```

Covers: server identity, tool discovery and schemas, structured output, every tool's validation and Authkey request format, template checks, duplicate guard, HTTP health, Host/Origin rejection, MCP over HTTP and STDIO, log redaction, error masking, env validation, and the full OAuth flow (discovery, registration, metadata documents, sign-in, PKCE, code replay, refresh rotation and replay, revocation, scopes and 403 step-up, disconnect, customer isolation, encryption at rest).

The MongoDB store is verified separately against a real MongoDB server (not part of `npm test`, which needs no database).

Manual check with MCP Inspector:

```bash
npm run build
npx @modelcontextprotocol/inspector --cli node dist/index.js --transport=stdio --method tools/list
```

## Docker

```bash
docker build -t authkey-mcp .
docker run --rm -p 3000:3000 \
  -e PUBLIC_BASE_URL=https://mcp.authkey.io \
  -e AUTH_MODE=oauth -e AUTH_STORE=mongo -e MONGODB_URI=mongodb://... \
  -e CREDENTIALS_ENCRYPTION_KEY=... -e AUTHKEY_MODE=live -e TRUST_PROXY=1 \
  authkey-mcp
```

The container serves HTTP only. HTTPS terminates at the load balancer or reverse proxy in front of it.

## Troubleshooting

- **Every test suite fails with `Cannot read properties of undefined (reading 'config')` on Windows.** The shell's working directory has a lowercase drive letter (`d:\…`), which makes Vitest load twice. Run tests through `npm test`, which normalizes the path. Calling `npx vitest` directly skips that fix.
- **`403` from `/mcp` or `/health`.** The request's `Host` (or browser `Origin`) is not allowed. Set `PUBLIC_BASE_URL` to the public origin, or add the hostname to `ALLOWED_HOSTS` / `ALLOWED_ORIGINS`.
- **Sign-in page says "The redirect address is not registered for this app".** The app sent a `redirect_uri` different from the one it registered; they must match exactly.
- **`401 invalid_token` right after connecting.** The token was issued for another `resource` URL: `PUBLIC_BASE_URL` must be the exact public origin clients use.
- **STDIO client shows garbage or disconnects.** Something wrote to stdout. All logging must go through `utils/logger.ts`, which writes to stderr.

## Roadmap

1. ✅ Project initialization and basic MCP server
2. ✅ First working tool using mock data (`check_balance`)
3. ✅ Real Authkey account APIs (plus OTP/2FA)
4. ✅ SMS and WhatsApp (`get_templates`, `send_sms`, `send_whatsapp_template`, `send_whatsapp`)
5. ✅ Email, Voice and RCS (`send_email`, `send_voice`, `send_flash_call`, `get_flash_call_status`, `send_rcs`)
6. ✅ Contacts (`add_contact`, `add_contacts`) and `get_template`. Message history and contact listing: no Authkey API exists. Campaigns use the bulk APIs; reports use console endpoints.
7. ✅ OAuth 2.1 and multi-customer authentication (MongoDB, encrypted keys, scopes, disconnect)
8. ✅ Resources (balance, profile, templates) and prompts (5 flows)
9. ✅ Security hardening (shared rate limits and send guard in MongoDB, send limits, SSRF fixes, OAuth fixes, refused-request logging, production checks)
10. Deployment and ChatGPT / Claude compatibility

ChatGPT and Claude connection instructions will be added once those flows are tested (Phase 10).
