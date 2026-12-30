// Admin-only page wrapper. The shared wrapper and amber.css also serve public pages, so they stay as they are.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type express from "express";
import { amberCssHref, amberPageHeaders, escapeHtml } from "../web/html.js";

export type AdminChrome = {
  /** Header links, for signed-in pages only. */
  nav?: "main" | "school" | "account";
  /** Session CSRF token for the Sign out button. Set on signed-in pages. */
  signOut?: string;
  /** The page shows its own message, so an error status does not wrap the whole body. */
  inline?: boolean;
  /** A single small panel, used while signed out. */
  narrow?: boolean;
};

const NAV = {
  main: '<a href="#schools">Schools</a><a href="#pool">Number pool</a><a href="#maintenance">Maintenance</a><a href="/amber/admin/account">Account</a>',
  school: '<a href="/amber/admin">Back to schools</a><a href="/amber/admin/account">Account</a>',
  account: '<a href="/amber/admin">Back to schools</a>',
};

const signOutForm = (csrf: string) =>
  `<form method="post" action="/amber/admin/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Sign out</button></form>`;

let cssHref: string | undefined;

/** Stylesheet URL with a content hash, as amber.css has. */
function adminCssHref(): string {
  if (cssHref) return cssHref;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const beside = path.join(here, "../web/static/admin.css");
  // Compiled code lives in dist, so the source stylesheet is three levels up.
  const file = fs.existsSync(beside) ? beside : path.join(here, "../../../src/receptionist/web/static/admin.css");
  try {
    const version = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);
    cssHref = `/amber/static/admin.css?v=${version}`;
    return cssHref;
  } catch {
    return "/amber/static/admin.css";
  }
}

export function adminPageHtml(title: string, bodyHtml: string, chrome: AdminChrome = {}): string {
  const safeTitle = escapeHtml(title);
  return [
    "<!DOCTYPE html>",
    '<html lang="en-GB">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle}</title>`,
    `<link rel="stylesheet" href="${amberCssHref()}">`,
    `<link rel="stylesheet" href="${adminCssHref()}">`,
    "</head>",
    `<body class="admin${chrome.narrow ? " narrow" : ""}">`,
    '<a class="skip" href="#content">Skip to content</a>',
    '<header class="admin-header"><p class="brand">AI Call Assist <span>Admin</span></p>',
    chrome.nav ? `<nav aria-label="Sections">${NAV[chrome.nav]}</nav>` : "",
    chrome.signOut ? signOutForm(chrome.signOut) : "",
    "</header>",
    '<main id="content">',
    `<h1>${safeTitle}</h1>`,
    bodyHtml,
    "</main>",
    "</body>",
    "</html>",
  ].join("");
}

/** Any error status gets the error panel, so callers keep their wording as it was. */
export function sendAdminPage(res: express.Response, status: number, title: string, bodyHtml: string, chrome: AdminChrome = {}): void {
  const body = status >= 400 && !chrome.inline ? `<div class="notice error" role="alert">${bodyHtml}</div>` : bodyHtml;
  res.status(status).set(amberPageHeaders()).send(adminPageHtml(title, body, chrome));
}
