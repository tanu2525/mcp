import type { Response } from "express";
import { SCOPE_LABELS, type Scope } from "./scopes.js";

/**
 * Server-rendered HTML for the sign-in / consent and disconnect pages.
 * No scripts. Every dynamic value is HTML-escaped. Pages are never cached or framed.
 */

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * Sends a page with strict headers. `formTargets` are extra origins a form may end up at:
 * browsers apply CSP form-action to the redirect after a POST, so the client's redirect
 * origin must be allowed or the final redirect back to the AI app is blocked.
 */
export function sendPage(res: Response, status: number, html: string, formTargets: string[] = []): void {
  res
    .status(status)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Content-Security-Policy":
        `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; ` +
        `form-action 'self' ${formTargets.join(" ")}; frame-ancestors 'none'; base-uri 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      // Not "no-referrer": with it, browsers send "Origin: null" on the form POST, which the
      // Origin check rejects. "same-origin" sends our origin to ourselves and nothing to other sites.
      "Referrer-Policy": "same-origin",
    })
    .send(html);
}

const STYLE = `
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f5f7;color:#1d2430;margin:0}
  main{max-width:440px;margin:48px auto;background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
  h1{font-size:20px;margin:0 0 6px} p{line-height:1.45} .muted{color:#5b6472;font-size:14px}
  label{display:block;font-weight:600;font-size:14px;margin:16px 0 6px}
  input[type=text],input[type=email],input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #c9ced6;border-radius:8px;font-size:15px}
  fieldset{border:1px solid #e1e4e9;border-radius:8px;margin:18px 0 0;padding:10px 14px}
  legend{font-weight:600;font-size:14px;padding:0 4px} .scope{display:flex;gap:8px;align-items:flex-start;margin:8px 0;font-size:14px}
  .actions{display:flex;gap:10px;margin-top:22px} button{flex:1;padding:11px;border-radius:8px;font-size:15px;cursor:pointer;border:1px solid #c9ced6;background:#fff}
  button.primary{background:#1a56db;color:#fff;border-color:#1a56db}
  .error{background:#fdecec;color:#8a1c1c;border-radius:8px;padding:10px 12px;font-size:14px;margin-top:14px}
  .warn{background:#fff6e0;color:#6b4a00;border-radius:8px;padding:10px 12px;font-size:14px;margin-top:14px}
  code{background:#f0f2f5;padding:1px 5px;border-radius:4px}`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;
}

export interface ConsentPageInput {
  requestId: string;
  csrf: string;
  clientName: string;
  redirectHost: string;
  loopbackRedirect: boolean;
  scopes: Scope[];
  email?: string;
  error?: string;
}

export function consentPage(p: ConsentPageInput): string {
  const scopeBoxes = p.scopes
    .map(
      (s) =>
        `<label class="scope"><input type="checkbox" name="scope" value="${escapeHtml(s)}" checked> <span>${escapeHtml(SCOPE_LABELS[s])}</span></label>`,
    )
    .join("");
  return layout(
    "Connect your Authkey account",
    `<h1>Connect your Authkey account</h1>
<p class="muted">An app calling itself <strong>${escapeHtml(p.clientName)}</strong> wants to use your Authkey account.
The app chose this name itself; it is not verified.</p>
<p>After you approve, you will be sent to <strong><code>${escapeHtml(p.redirectHost)}</code></strong>.
Only continue if that is the app you are connecting (for example claude.ai or chatgpt.com).</p>
${p.loopbackRedirect ? `<div class="warn">This app runs on your own computer (<code>${escapeHtml(p.redirectHost)}</code>). Only continue if you started this connection yourself.</div>` : ""}
${p.error ? `<div class="error">${escapeHtml(p.error)}</div>` : ""}
<form method="post" action="/authorize" autocomplete="off">
  <input type="hidden" name="request_id" value="${escapeHtml(p.requestId)}">
  <input type="hidden" name="csrf" value="${escapeHtml(p.csrf)}">
  <label for="email">Authkey account email</label>
  <input id="email" type="email" name="email" required maxlength="254" value="${escapeHtml(p.email ?? "")}">
  <label for="api_key">Authkey API key</label>
  <input id="api_key" type="password" name="api_key" required maxlength="200" autocomplete="off">
  <p class="muted">Find it in the Authkey dashboard. It is stored encrypted on this server and is never shown to the AI app.</p>
  <fieldset><legend>Allow ${escapeHtml(p.clientName)} to:</legend>${scopeBoxes}</fieldset>
  <div class="actions">
    <button type="submit" name="decision" value="deny">Cancel</button>
    <button type="submit" name="decision" value="approve" class="primary">Connect</button>
  </div>
</form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export function disconnectPage(p: { error?: string; done?: boolean }): string {
  if (p.done) {
    return messagePage(
      "Authkey account disconnected",
      "Your stored Authkey key was deleted and every AI app connected to this account was signed out.",
    );
  }
  return layout(
    "Disconnect your Authkey account",
    `<h1>Disconnect your Authkey account</h1>
<p class="muted">Deletes the Authkey key stored on this server and signs out every AI app connected with it.
Enter the same email and API key to confirm it is your account.</p>
${p.error ? `<div class="error">${escapeHtml(p.error)}</div>` : ""}
<form method="post" action="/disconnect" autocomplete="off">
  <label for="email">Authkey account email</label>
  <input id="email" type="email" name="email" required maxlength="254">
  <label for="api_key">Authkey API key</label>
  <input id="api_key" type="password" name="api_key" required maxlength="200" autocomplete="off">
  <div class="actions"><button type="submit" class="primary">Disconnect</button></div>
</form>`,
  );
}
