# authkey-mcp

Model Context Protocol (MCP) server for [Authkey](https://authkey.io): lets MCP-compatible AI clients (ChatGPT, Claude and others) use a customer's Authkey account for SMS, WhatsApp, Email, Voice and RCS.

One server serves every client. There is no per-platform backend.

> **Status: Phase 1 of 10.** The server runs over STDIO and Streamable HTTP and exposes one diagnostic tool, `get_server_status`. No Authkey API calls, authentication or messaging exist yet.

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
2. First working tool using mock data
3. Real Authkey account APIs
4. SMS and WhatsApp
5. Email, Voice and RCS
6. Contacts and history
7. OAuth 2.1 and multi-customer authentication (MongoDB)
8. Resources and prompts
9. Testing and security hardening
10. Deployment and ChatGPT / Claude compatibility

ChatGPT and Claude connection instructions will be added once those flows are tested (Phase 10).
