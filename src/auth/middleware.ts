import type { NextFunction, Request, RequestHandler, Response } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { SCOPES, requiredScope, type Scope } from "./scopes.js";
import type { TokenService } from "./token.service.js";

/**
 * Middleware for the /mcp endpoint in OAuth mode.
 *
 * 1. requireBearerAuth (MCP SDK): a valid, unexpired access token issued for THIS
 *    resource, else 401 with WWW-Authenticate pointing at the resource metadata.
 * 2. requireToolScopes: a tools/call (or resources/read) whose scope the token lacks gets
 *    403 insufficient_scope, so the client can ask the user for more access (step-up).
 *    Tool handlers check the scope again (defence in depth).
 */

export function mcpAuth(options: { tokens: TokenService; resource: string; resourceMetadataUrl: string }): RequestHandler[] {
  return [
    requireBearerAuth({
      verifier: options.tokens,
      resourceMetadataUrl: options.resourceMetadataUrl,
      expectedResource: new URL(options.resource),
    }),
    requireToolScopes(options.resourceMetadataUrl),
  ];
}

export function requireToolScopes(resourceMetadataUrl: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const auth = (req as Request & { auth?: AuthInfo }).auth;
    if (!auth) return next();
    const needed = new Set<Scope>();
    const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
    for (const m of messages) {
      const msg = m as { method?: unknown; params?: { name?: unknown } } | undefined;
      if (msg?.method === "tools/call" && typeof msg.params?.name === "string") {
        for (const s of requiredScope(msg.params.name)) needed.add(s);
      }
      // Resources are account data (balance, profile, templates).
      if (msg?.method === "resources/read") needed.add(SCOPES.read);
    }
    const missing = [...needed].filter((s) => !auth.scopes.includes(s));
    if (!missing.length) return next();

    const description = `This action needs permission: ${missing.join(", ")}. Reconnect Authkey and allow it.`;
    res
      .status(403)
      .set(
        "WWW-Authenticate",
        `Bearer error="insufficient_scope", scope="${[...needed].join(" ")}", ` +
          `resource_metadata="${resourceMetadataUrl}", error_description="${description}"`,
      )
      .json({ error: "insufficient_scope", error_description: description });
  };
}
