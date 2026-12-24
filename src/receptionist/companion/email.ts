import { formatLondonDateTime } from "../../london-time.js";
import { escapeHtml } from "../web/html.js";

export type CallNotificationEmail = {
  receptionistName: string;
  schoolName: string;
  needsYouHeadline: string;
  needsYouSummary: string;
  phoneNumber: string;
  callReason: string;
  startedAt: Date;
  summaryHeadline: string;
  summaryBody: string;
  openInAmberUrl: string;
  viewCallUrl: string;
  /** Optional pupil qualification as label and value pairs. Blank fields are left out by the caller. */
  qualification?: Array<[string, string]>;
  /** A current pupil with a problem today. */
  urgent?: boolean;
  /** Their postcode is outside the ones the school covers. */
  outOfArea?: boolean;
};

export function renderCallNotificationEmail(input: CallNotificationEmail): { subject: string; text: string; html: string } {
  const receptionist = input.receptionistName.trim() || "Amber";
  const when = formatLondonDateTime(input.startedAt);
  const phone = input.phoneNumber.trim() || "Unknown";
  const tel = telHref(phone);
  const whatsapp = whatsappHref(phone);
  const subject = `${input.urgent ? "[URGENT TODAY] " : ""}${input.outOfArea ? "[Out of area] " : ""}New call received: ${phone}`;
  const callReason = input.outOfArea ? `${input.callReason} (out of area)` : input.callReason;
  const needsLabel = input.urgent ? "URGENT TODAY · NEEDS YOU" : "NEEDS YOU · 1";
  const qualification = input.qualification ?? [];

  const text = [
    `${receptionist} by Driving School Solutions`,
    input.schoolName,
    "New Call Received",
    "",
    needsLabel,
    input.needsYouHeadline,
    input.needsYouSummary,
    `Open in AI Call Assist: ${input.openInAmberUrl}`,
    "",
    "CALL DETAILS",
    `Phone Number: ${phone}`,
    `Call Reason: ${callReason}`,
    `UK Call Time: ${when.date}, ${when.time} (London)`,
    tel ? `Call: ${tel}` : "",
    whatsapp ? `WhatsApp: ${whatsapp}` : "",
    ...(qualification.length ? ["", "ABOUT THE PUPIL", ...qualification.map(([label, value]) => `${label}: ${value}`)] : []),
    "",
    "CALL SUMMARY",
    input.summaryHeadline,
    input.summaryBody,
    "",
    `View Call Details: ${input.viewCallUrl}`,
  ]
    .filter((line) => line !== "")
    .join("\n");

  const html = `<!DOCTYPE html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${escapeHtml(subject)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 0; background: #f4f6fb; color: #1b2430; font-family: Arial, Helvetica, sans-serif; }
    .wrap { max-width: 560px; margin: 0 auto; padding: 16px; }
    .card { background: #ffffff; border-radius: 16px; padding: 20px; margin: 0 0 12px; }
    .badge { display: inline-block; background: #e8eefc; color: #1b2430; border-radius: 999px; padding: 6px 12px; font-size: 13px; font-weight: 700; }
    .kicker { margin: 12px 0 0; font-size: 22px; font-weight: 700; }
    .needs { background: #fff4e5; }
    .label { margin: 0 0 8px; font-size: 12px; letter-spacing: 0.08em; font-weight: 700; color: #8a5a00; }
    .headline { margin: 0 0 8px; font-size: 20px; font-weight: 700; }
    .muted { color: #4b5568; line-height: 1.5; }
    .row { margin: 0 0 10px; }
    .row strong { display: block; font-size: 12px; color: #4b5568; }
    .actions { display: flex; gap: 8px; }
    .btn { display: inline-block; text-decoration: none; color: #ffffff; font-weight: 700; border-radius: 10px; padding: 12px 16px; text-align: center; }
    .call { background: #4786ee; flex: 1; }
    .whatsapp { background: #22c55e; flex: 1; }
    .cta { background: #4786ee; width: 100%; box-sizing: border-box; }
    a.link { color: #4786ee; font-weight: 700; }
    @media (prefers-color-scheme: dark) {
      body { background: #0f141c; color: #eef2f8; }
      .card { background: #1a2230; }
      .badge { background: #243044; color: #eef2f8; }
      .needs { background: #3a2a12; }
      .label { color: #f0c36a; }
      .muted, .row strong { color: #b7c0ce; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="badge">${escapeHtml(receptionist)} by Driving School Solutions</div>
      <p class="muted">${escapeHtml(input.schoolName)}</p>
      <p class="kicker">New Call Received</p>
    </div>
    <div class="card needs"${input.urgent ? ' style="border: 3px solid #ff7851"' : ""}>
      <p class="label">${needsLabel}</p>
      <p class="headline">${escapeHtml(input.needsYouHeadline)}</p>
      <p class="muted">${escapeHtml(input.needsYouSummary)}</p>
      <p><a class="link" href="${escapeHtml(input.openInAmberUrl)}">Open in AI Call Assist</a></p>
    </div>
    <div class="card">
      <p class="label" style="color:inherit">CALL DETAILS</p>
      <p class="row"><strong>Phone Number</strong>${escapeHtml(phone)}</p>
      <p class="row"><strong>Call Reason</strong>${escapeHtml(callReason)}</p>
      <p class="row"><strong>UK Call Time</strong>${escapeHtml(`${when.date}, ${when.time} (London)`)}</p>
      <p class="row"><strong>Quick Contact</strong></p>
      <div class="actions">
        ${tel ? `<a class="btn call" href="${escapeHtml(tel)}">Call</a>` : ""}
        ${whatsapp ? `<a class="btn whatsapp" href="${escapeHtml(whatsapp)}">WhatsApp</a>` : ""}
      </div>
    </div>
    ${
      qualification.length
        ? `<div class="card">
      <p class="label" style="color:inherit">ABOUT THE PUPIL</p>
      ${qualification.map(([label, value]) => `<p class="row"><strong>${escapeHtml(label)}</strong>${escapeHtml(value)}</p>`).join("\n      ")}
    </div>
    `
        : ""
    }<div class="card">
      <p class="label" style="color:inherit">CALL SUMMARY</p>
      <p class="headline">${escapeHtml(input.summaryHeadline)}</p>
      <p class="muted">${escapeHtml(input.summaryBody)}</p>
    </div>
    <div class="card">
      <a class="btn cta" href="${escapeHtml(input.viewCallUrl)}">View Call Details</a>
    </div>
  </div>
</body>
</html>`;

  return { subject, text, html };
}

export function companionCallUrl(baseUrl: string, callId?: string): string {
  const base = baseUrl.replace(/\/$/, "") || "https://dss-voice-agent.onrender.com";
  return callId ? `${base}/amber/app/calls/${encodeURIComponent(callId)}` : `${base}/amber/app`;
}

function telHref(phone: string): string | undefined {
  const digits = phone.replace(/[^\d+]/g, "");
  if (!digits || digits === "Unknown") return undefined;
  return `tel:${digits}`;
}

function whatsappHref(phone: string): string | undefined {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) return undefined;
  const international = digits.startsWith("0") ? `44${digits.slice(1)}` : digits;
  return `https://wa.me/${international}`;
}
