import { receptionistConfig } from "./config.js";
import { escapeHtml } from "./web/html.js";

/** The AI Call Assist support address shown to schools. */
export const SUPPORT_EMAIL = "aicallassist@drivingschoolsolutions.co.uk";

const SITE = "https://drivingschoolsolutions.co.uk";
const LOGO = `${SITE}/wp-content/uploads/2026/03/Website-Logo.png`;

type Lookup = (to: string) => Promise<string | undefined>;
let unsubscribeLookup: Lookup | undefined;

/** Set once at start-up, so this file needs no database of its own. */
export function setUnsubscribeLookup(lookup: Lookup): void {
  unsubscribeLookup = lookup;
}

/**
 * The HTML version of an email to a school: logo, content and footer. Returns undefined for mail
 * that only goes to the owner, which stays as it was.
 */
export async function brandedHtml(message: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}): Promise<string | undefined> {
  const { adminEmail, adminApprovalEmail, adminCopyEmail } = receptionistConfig;
  const owners = new Set([adminEmail, adminApprovalEmail, adminCopyEmail].map((item) => item.toLowerCase()).filter(Boolean));
  const recipients = message.to.split(",").map((item) => item.trim()).filter(Boolean);
  if (recipients.every((item) => owners.has(item.toLowerCase()))) return undefined;

  let unsubscribe: string | undefined;
  try {
    unsubscribe = await unsubscribeLookup?.(recipients[0]!);
  } catch (err) {
    // The email matters more than its unsubscribe link.
    console.error("[email-design] unsubscribe lookup failed", err instanceof Error ? err.name : "error");
  }

  // The call alert has its own layout, so it only gains the logo and footer.
  if (message.html?.includes('<div class="wrap">')) {
    return message.html
      .replace('<div class="wrap">', () => `<div class="wrap">${table(header())}`)
      .replace(/<\/div>\s*<\/body>/, () => `${table(footer(unsubscribe))}</div></body>`);
  }
  const own = message.html?.match(/<body[^>]*>([\s\S]*)<\/body>/)?.[1] ?? message.html;
  const content = own ?? textToHtml(message.text);
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(message.subject)}</title>
</head>
<body style="margin:0;background:#f4f7fb;padding:14px;font-family:Arial,Helvetica,sans-serif;color:#35404e">
<!--[if mso]><table role="presentation" width="560" align="center"><tr><td><![endif]-->
${table(`${header()}<tr><td style="padding:26px 28px 8px;font-size:15px;line-height:1.6;overflow-wrap:anywhere"><h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#0b3665">${escapeHtml(message.subject)}</h1>${content}</td></tr>${footer(unsubscribe)}`)}
<!--[if mso]></td></tr></table><![endif]-->
</body>
</html>`;
}

function table(rows: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto 12px;background:#ffffff;border-radius:14px;overflow:hidden">${rows}</table>`;
}

function header(): string {
  return `<tr><td style="padding:22px 28px;background:#ffffff;border-top:5px solid #EB7516;border-bottom:1px solid #e6ebf2"><a href="${SITE}"><img src="${LOGO}" width="210" alt="Driving School Solutions" style="display:block;border:0;height:auto;color:#0b3665;font-weight:bold"></a></td></tr>`;
}

function footer(unsubscribe: string | undefined): string {
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}" style="color:#ffffff">${label}</a>`;
  const legal = [
    link(`${SITE}/privacy-policy/`, "Privacy Policy"),
    link(`${SITE}/terms-and-conditions/`, "Terms and Conditions"),
    ...(unsubscribe ? [link(unsubscribe, "Unsubscribe from weekly summary")] : []),
  ].join(" &nbsp;|&nbsp; ");
  // U+FE0E asks for the plain symbol, not the emoji.
  return `<tr><td style="padding:18px 28px;background:#0b3665;color:#c9d6ea;font-size:12px;line-height:1.6"><strong style="color:#ffffff">AI Call Assist</strong> by ${link(SITE, "Driving School Solutions")}<br>&#9742;&#65038;&nbsp; ${link("tel:+442081941993", "020 8194 1993")}<br>&#9993;&#65038;&nbsp; ${link("mailto:${SUPPORT_EMAIL}", "${SUPPORT_EMAIL}")}<div style="margin-top:12px;padding-top:10px;border-top:1px solid #2a5183;font-size:11px">Driving School Solutions Limited. Company number 17570778, registered in England and Wales.<br>${legal}</div></td></tr>`;
}

const P = '<p style="margin:0 0 16px">';

function textToHtml(text: string): string {
  let previous = "";
  return text
    .split("\n\n")
    .map((paragraph) => {
      const before = previous;
      previous = paragraph;
      const link = paragraph.match(/^([\s\S]*?)(https?:\/\/\S+)$/);
      if (link) {
        const lead = link[1]!.trim();
        const label = buttonLabel(lead || before);
        // "Buy a top-up pack:" is said by the button; a full sentence stays.
        const sentence = lead && !lead.endsWith(":") ? `${P}${escapeHtml(lead)}</p>` : "";
        return `${sentence}<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr><td bgcolor="#4786EE" style="border-radius:30px;mso-padding-alt:12px 24px"><a href="${escapeHtml(link[2]!)}" style="display:inline-block;padding:12px 24px;color:#ffffff;font-weight:bold;text-decoration:none">${label}</a></td></tr></table>`;
      }
      const code = paragraph.match(/^([\s\S]*:) (\d{6})$/);
      if (code) {
        return `${P}${escapeHtml(code[1]!)}</p><p style="margin:0 0 20px;font-size:32px;letter-spacing:8px;font-weight:bold;color:#0b3665;background:#f4f7fb;border-radius:10px;padding:14px;text-align:center">${code[2]}</p>`;
      }
      if (paragraph.startsWith("Calls answered:")) {
        const cell = "padding:8px 0;border-bottom:1px solid #e6ebf2";
        const rows = paragraph.split("\n").map((line) => {
          const [name = "", value = ""] = line.split(": ");
          return `<tr><td style="${cell}">${escapeHtml(name)}</td><td align="right" style="${cell};font-weight:bold;color:#0b3665">${escapeHtml(value)}</td></tr>`;
        });
        return `<table role="presentation" width="100%" style="border-collapse:collapse;margin:0 0 16px">${rows.join("")}</table>`;
      }
      return `${P}${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`;
    })
    .join("\n");
}

function buttonLabel(lead: string): string {
  if (/switch off/i.test(lead)) return "Switch off this weekly email";
  if (/set up/i.test(lead)) return "Set up your receptionist";
  if (/add a card/i.test(lead)) return "Add a card";
  if (/top-up/i.test(lead)) return "Buy a top-up";
  if (/update the card/i.test(lead)) return "Update your card";
  if (/restart/i.test(lead)) return "Restart your plan";
  if (/paid plan/i.test(lead)) return "Start a paid plan";
  if (/cancel|manage|change/i.test(lead)) return "Manage or cancel";
  return "Open link";
}
