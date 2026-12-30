import { config } from "./config.js";
import type { LeadRecord } from "./notify.js";
import { escapeHtml } from "./receptionist/web/html.js";

const LINE = "border-bottom:1px solid #e6ebf2";

/** The HTML version of a Formula Jon phone lead or message. The plain text is still sent. */
export function formulaJonLeadHtml(record: LeadRecord): string {
  const details = record.details ?? [];
  const detail = (key: string) => details.find((item) => item.key === key)?.value;
  const heading = record.type === "message" ? "New message" : "New lead";
  const name = record.name ?? "Caller";
  const phone = record.phone?.replace(/[^\d+]/g, "");

  const rows: Array<[string, string]> = [];
  for (const item of details) {
    if (["name", "phone", "message"].includes(item.key)) continue;
    // The same answer is also the preferred callback time, shown once below.
    if (item.key === "lesson_availability" && item.value === record.preferred_time) continue;
    rows.push([item.key === "lesson_type" ? "Lesson type" : item.label, capital(item.value)]);
  }
  if (record.preferred_time) rows.push(["Preferred callback", record.preferred_time]);
  if (record.from && record.from !== record.phone) rows.push(["Called from", readable(record.from)]);
  if (record.reason) rows.push(["Transfer reason", record.reason]);
  // Notes normally just repeats the enquiry type.
  if (record.notes && record.notes.replaceAll("_", " ") !== detail("enquiry_type")) rows.push(["Notes", record.notes]);

  const message = record.message ?? detail("message");
  const button = (href: string, label: string, colour: string) =>
    `<a href="${href}" style="display:inline-block;margin:0 8px 8px 0;padding:12px 28px;border-radius:30px;background:${colour};color:#ffffff;font-weight:bold;text-decoration:none">${label}</a>`;
  const table = rows
    .map(([label, value], index) => {
      const line = index < rows.length - 1 ? `;${LINE}` : "";
      return `<tr><td style="padding:9px 12px 9px 0;color:#6b7686${line}">${escapeHtml(label)}</td><td align="right" style="padding:9px 0;font-weight:bold${line}">${escapeHtml(value)}</td></tr>`;
    })
    .join("");
  const foot = [
    `${record.type === "message" ? "Message" : "Lead"} taken by ${config.formulaJonAgentName}, ${ukTime(record.receivedAt)}`,
    record.dualcontrol === "sent" ? "Copied to DualControl" : "",
    record.dualcontrol === "skipped" ? "Not copied to DualControl" : "",
    record.dualcontrol === "failed" ? "DualControl could not be reached" : "",
    `Call reference ${record.callId.slice(0, 8)}`,
  ].filter(Boolean);

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
</head>
<body style="margin:0;background:#f4f7fb;padding:14px;font-family:Arial,Helvetica,sans-serif;color:#35404e">
<!--[if mso]><table role="presentation" width="560" align="center"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:18px 28px;background:#0b3665;border-top:5px solid #EB7516;color:#c9d6ea;font-size:13px">Formula Jon Driving School<div style="margin-top:4px;font-size:22px;font-weight:bold;color:#ffffff">${heading}</div></td></tr>
<tr><td style="padding:24px 28px 8px;overflow-wrap:anywhere">
<div style="font-size:22px;font-weight:bold;color:#0b3665">${escapeHtml(name)}</div>
${phone ? `<div style="margin:4px 0 16px;font-size:16px">${escapeHtml(readable(record.phone!))}</div>\n${button(`tel:${phone}`, "Call", "#4786EE")}${button(`sms:${phone}`, "Text", "#EB7516")}` : ""}
</td></tr>
${message ? `<tr><td style="padding:8px 28px;overflow-wrap:anywhere"><div style="background:#f4f7fb;border-radius:10px;padding:14px 16px;font-size:15px;line-height:1.6">${escapeHtml(message)}</div></td></tr>` : ""}
<tr><td style="padding:8px 28px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse">${table}</table></td></tr>
<tr><td style="padding:16px 28px;background:#eef2f8;font-size:12px;line-height:1.6;color:#6b7686">${foot.map(escapeHtml).join("<br>")}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</body>
</html>`;
}

function capital(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** UK mobiles read as 07700 900123; anything else stays as given. */
function readable(phone: string): string {
  return phone.replace(/^\+44(7\d{3})(\d{6})$/, "0$1 $2");
}

function ukTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ...options }).format(date);
  const time = part({ hour: "numeric", minute: "2-digit", hourCycle: "h12" }).replace(/\s/g, "").toLowerCase();
  return `${part({ day: "numeric", month: "long", year: "numeric" })} at ${time}`;
}
