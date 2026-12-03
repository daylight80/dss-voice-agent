/** Server-rendered pages. Interpolated values are escaped. */

import crypto from "node:crypto";
import type express from "express";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

export function sendPage(res: express.Response, status: number, title: string, message: string): void {
  const nonce = crypto.randomBytes(16).toString("base64");
  res
    .status(status)
    .set({
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    })
    .type("html")
    .send(`<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
body{font-family:Urbanist,system-ui,sans-serif;color:#0b3665;max-width:34rem;margin:0 auto;padding:2rem 1.25rem;line-height:1.5}
h1{color:#0b3665;border-bottom:4px solid #4786ee;padding-bottom:.5rem}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`);
}
