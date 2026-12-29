import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type express from "express";
import { receptionistConfig } from "../config.js";

/** Escape text that is placed in HTML. The default for every page. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STRIPE_FORM_ORIGINS = ["https://checkout.stripe.com", "https://billing.stripe.com"];

/**
 * Chromium applies form-action to redirect targets of a form POST.
 * Allow only this site, the configured WordPress origins, and Stripe.
 */
export function amberContentSecurityPolicy(): string {
  const origins = uniqueOrigins([
    originOf(receptionistConfig.wpThankYouUrl),
    originOf(receptionistConfig.wpProductUrl),
    ...STRIPE_FORM_ORIGINS,
  ]);
  const formAction = ["'self'", ...origins].join(" ");
  return `default-src 'self'; font-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`;
}

export function amberPageHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": amberContentSecurityPolicy(),
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  };
}

export type AmberOnboardingStep = "website" | "details" | "review" | "done";

export type AmberPageOptions = {
  step?: AmberOnboardingStep;
  headHtml?: string;
};

const STEPS: Array<{ id: AmberOnboardingStep; label: string }> = [
  { id: "website", label: "Website" },
  { id: "details", label: "Details" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
];

/** Shared Amber HTML: self-hosted Urbanist, brand header, optional onboarding steps. */
export function amberPageHtml(title: string, bodyHtml: string, options: AmberPageOptions = {}): string {
  const safeTitle = escapeHtml(title);
  return [
    "<!DOCTYPE html>",
    '<html lang="en-GB">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle}</title>`,
    `<link rel="stylesheet" href="${amberCssHref()}">`,
    options.headHtml ?? "",
    "</head>",
    "<body>",
    '<header class="site-header"><div class="site-header-inner"><p class="brand">AI Call Assist by Driving School Solutions</p></div></header>',
    '<div class="page">',
    '<main class="card">',
    options.step ? stepList(options.step) : "",
    `<h1>${safeTitle}</h1>`,
    bodyHtml,
    "</main>",
    "</div>",
    "</body>",
    "</html>",
  ].join("");
}

export function sendAmberPage(
  res: express.Response,
  status: number,
  title: string,
  bodyHtml: string,
  options: AmberPageOptions = {},
): void {
  res.status(status).set(amberPageHeaders()).send(amberPageHtml(title, bodyHtml, options));
}

/**
 * A short status page. Uses the same self-hosted Urbanist stylesheet as the
 * rest of Amber.
 */
/** Mail scanners open links, so a one-time link is only used up when this button is pressed. */
export function sendContinuePage(res: express.Response, action: string, label: string): void {
  sendAmberPage(res, 200, label, `<form method="post" action="${escapeHtml(action)}"><button type="submit">${escapeHtml(label)}</button></form>`);
}

export function sendPage(res: express.Response, status: number, title: string, bodyHtml: string): void {
  sendAmberPage(res, status, title, bodyHtml);
}

export function sendParagraphs(res: express.Response, status: number, title: string, paragraphs: string[]): void {
  const body = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("");
  sendPage(res, status, title, body);
}

function stepList(current: AmberOnboardingStep): string {
  const currentIndex = STEPS.findIndex((step) => step.id === current);
  const items = STEPS.map((step, index) => {
    const state = index < currentIndex ? "is-complete" : index === currentIndex ? "is-current" : "";
    const currentAttr = index === currentIndex ? ' aria-current="step"' : "";
    return `<li class="${state}"${currentAttr}>${step.label}</li>`;
  }).join("");
  return `<ol class="steps" aria-label="Set-up progress">${items}</ol>`;
}

const AMBER_CSS_HREF = "/amber/static/amber.css";

let cachedCssVersion: string | undefined;
let cssLookupFailed = false;

/** Stylesheet URL with a content hash so a 24-hour cache still picks up CSS changes. */
export function amberCssHref(): string {
  const version = amberCssVersion();
  return version ? `${AMBER_CSS_HREF}?v=${version}` : AMBER_CSS_HREF;
}

export function amberCssVersion(): string {
  if (cachedCssVersion) return cachedCssVersion;
  if (cssLookupFailed) return "";
  try {
    const file = cssFile();
    cachedCssVersion = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);
    return cachedCssVersion;
  } catch (err) {
    cssLookupFailed = true;
    console.warn(
      "[amber] could not read amber.css for cache-busting; serving /amber/static/amber.css without a version",
      err instanceof Error ? err.message : "error",
    );
    return "";
  }
}

function cssFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const beside = path.join(here, "static/amber.css");
  // Compiled html.js lives in dist/receptionist/web, so the source stylesheet is three levels up.
  const fromSrc = path.join(here, "../../../src/receptionist/web/static/amber.css");
  if (fs.existsSync(beside)) return beside;
  return fromSrc;
}

function originOf(raw: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function uniqueOrigins(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    origins.push(value);
  }
  return origins;
}
