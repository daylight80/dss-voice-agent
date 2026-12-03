/** Server-rendered pages. Interpolated values are escaped unless they came from `html`. */

import crypto from "node:crypto";
import type express from "express";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

export class Markup {
  constructor(readonly value: string) {}
}

type Part = Markup | string | number | false | null | undefined | Part[];

function show(part: Part): string {
  if (part instanceof Markup) return part.value;
  if (Array.isArray(part)) return part.map(show).join("");
  return part === false || part === null || part === undefined ? "" : escapeHtml(String(part));
}

export function html(strings: TemplateStringsArray, ...parts: Part[]): Markup {
  return new Markup(strings.reduce((out, text, i) => out + show(parts[i - 1]) + text));
}

// Navy text and buttons: white on the brand blue and coral fails contrast, so they are accents only.
const STYLE = `
body{font-family:Urbanist,system-ui,sans-serif;color:#0b3665;background:#fff;max-width:36rem;margin:0 auto;padding:2rem 1.25rem;line-height:1.5}
h1{border-bottom:4px solid #4786ee;padding-bottom:.5rem;line-height:1.2}
label,legend{display:block;font-weight:600;margin-top:1rem}
fieldset{border:0;padding:0;margin:1.5rem 0 0;min-width:0}
legend{font-size:1.2rem;padding:0}
input,textarea{box-sizing:border-box;width:100%;font:inherit;color:inherit;border:2px solid #0b3665;border-radius:6px;padding:.5rem}
input[type=checkbox]{width:1.25rem;height:1.25rem;margin:0 .5rem 0 0;vertical-align:middle}
input[type=time]{width:auto}
.tick{font-weight:400;margin-top:.5rem}
.day{display:flex;flex-wrap:wrap;gap:.75rem;align-items:end}
.day label{margin-top:.5rem;font-weight:400}
.day strong{flex-basis:100%;margin-top:1rem}
.hint{margin:.25rem 0}
.error{color:#a3210b;font-weight:600;margin:.25rem 0}
[aria-invalid=true]{border-color:#a3210b}
.preview{border-left:4px solid #8559e6;padding:.5rem 1rem;margin:1rem 0}
button,.button{font:inherit;font-weight:600;background:#0b3665;color:#fff;border:2px solid #0b3665;border-radius:6px;padding:.75rem 1.5rem;margin:1.5rem .5rem 0 0;cursor:pointer;display:inline-block;text-decoration:none}
.secondary{background:#fff;color:#0b3665}
:focus-visible{outline:3px solid #4786ee;outline-offset:2px}
summary{font-weight:600;margin-top:1rem;cursor:pointer}
dt{font-weight:600;margin-top:1rem}
dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
a{color:inherit}
.scroll{overflow-x:auto}
table{border-collapse:collapse;margin:1rem 0;font-size:.9rem}
th,td{text-align:left;vertical-align:top;padding:.35rem .6rem;border-bottom:1px solid #c9d6e8}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
.wide{max-width:64rem}
`;

export function sendDocument(
  res: express.Response,
  status: number,
  title: string,
  content: Markup,
  /** `script` is our own code, never anything a visitor typed. */
  options: { script?: string; formTargets?: string[]; wide?: boolean } = {},
): void {
  const nonce = crypto.randomBytes(16).toString("base64");
  const formAction = ["'self'", ...(options.formTargets ?? [])].join(" ");
  res
    .status(status)
    .set({
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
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
<style nonce="${nonce}">${STYLE}</style>
</head>
<body${options.wide ? ' class="wide"' : ""}><main><h1>${escapeHtml(title)}</h1>
${content.value}
</main>
${options.script ? `<script nonce="${nonce}">${options.script}</script>` : ""}
</body>
</html>`);
}

export function sendPage(res: express.Response, status: number, title: string, message: string): void {
  sendDocument(res, status, title, html`<p>${message}</p>`);
}
