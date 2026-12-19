import type express from "express";

/** Escape text that is placed in HTML. The default for every page. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

/**
 * A short page. No third-party fonts or scripts. Onboarding styling, including
 * the self-hosted Urbanist files, arrives with the onboarding pages.
 */
export function sendPage(
  res: express.Response,
  status: number,
  title: string,
  bodyHtml: string,
): void {
  const safeTitle = escapeHtml(title);
  const html = `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  body { margin: 2rem; color: #0b3665; background: #fff; font: 18px/1.5 Georgia, serif; }
  button { font: inherit; color: #fff; background: #0b3665; border: 0; padding: 0.6rem 1rem; }
</style>
</head>
<body>
<h1>${safeTitle}</h1>
${bodyHtml}
</body>
</html>`;
  res.status(status).set(HEADERS).send(html);
}

export function sendParagraphs(res: express.Response, status: number, title: string, paragraphs: string[]): void {
  const body = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("");
  sendPage(res, status, title, body);
}
