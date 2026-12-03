/**
 * The boxed email a school gets after a call. One description of the boxes
 * makes both the HTML and the plain-text version, so they cannot disagree.
 * No pictures, fonts or scripts from anywhere else.
 */

import { html, type Markup } from "../web/html.js";

export type Box = {
  title: string;
  /** Label and value. A row with no value is left out. */
  rows?: Array<[string, unknown]>;
  text?: string;
};

export type CallEmail = {
  school: string;
  heading: string;
  /** The number to put on the Call and WhatsApp buttons, as the caller gave it. */
  number?: string;
  /** The first box carries the buttons. */
  boxes: Box[];
  signOff: string;
};

/** A number safe to put in a link, or nothing: what the caller said is free text. */
export function dialable(raw: string | undefined): string | undefined {
  const number = raw?.replace(/\(0\)/, "").replace(/[\s().-]/g, "");
  return number && /^(\+\d{10,15}|0\d{9,10})$/.test(number) ? number : undefined;
}

/** WhatsApp only for UK mobiles. */
export function whatsappLink(number: string): string | undefined {
  const mobile = number.replace(/^0/, "+44").match(/^\+(447\d{9})$/);
  return mobile ? `https://wa.me/${mobile[1]}` : undefined;
}

const filled = (rows: Box["rows"] = []) =>
  rows.filter((row): row is [string, string] => typeof row[1] === "string" && row[1] !== "");

const NAVY = "#0b3665";
const button = (href: string, label: string, colour: string) =>
  html`<a href="${href}" style="display:inline-block;margin:0 8px 8px 0;padding:12px 22px;border-radius:6px;background:${colour};color:#ffffff;font-weight:bold;text-decoration:none">${label}</a>`;

function boxHtml(box: Box, buttons: Markup | false): Markup {
  return html`<div style="border:1px solid #c9d6e8;border-radius:8px;margin:0 0 16px;overflow:hidden">
<h2 style="margin:0;padding:12px 16px;background:#eef3fb;font-size:14px;letter-spacing:1px;text-transform:uppercase">${box.title}</h2>
<div style="padding:12px 16px">
${filled(box.rows).map(([label, value]) =>
    html`<p style="margin:0 0 10px;overflow-wrap:anywhere"><strong>${label}:</strong><br>${value}</p>`)}
${box.text ? html`<p style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere">${box.text}</p>` : false}
${buttons}
</div>
</div>`;
}

export function renderCallEmail(email: CallEmail): { text: string; html: string } {
  const boxes = email.boxes.filter((box) => box.text || filled(box.rows).length);
  const number = dialable(email.number);
  const whatsapp = number && whatsappLink(number);
  const buttons = number
    ? html`<p style="margin:14px 0 0">${button(`tel:${number}`, "Call", NAVY)}${whatsapp ? button(whatsapp, "WhatsApp", "#0f7a3d") : false}</p>`
    : false;
  return {
    text: [
      ...boxes.map((box) =>
        [box.title.toUpperCase(), ...filled(box.rows).map(([label, value]) => `${label}: ${value}`), box.text]
          .filter(Boolean).join("\n")),
      email.signOff,
    ].join("\n\n"),
    html: html`<!doctype html>
<html lang="en-GB"><body style="margin:0;padding:16px;background:#ffffff;color:${NAVY};font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5">
<div style="max-width:560px;margin:0 auto">
<p style="margin:0;text-align:center;font-size:22px;font-weight:bold">${email.school}</p>
<h1 style="margin:4px 0 20px;padding-bottom:10px;border-bottom:4px solid #4786ee;text-align:center;font-size:16px;font-weight:normal">${email.heading}</h1>
${boxes.map((box, i) => boxHtml(box, i === 0 && buttons))}
<p style="text-align:center;font-size:13px">${email.signOff}</p>
</div>
</body></html>`.value,
  };
}
