import assert from "node:assert/strict";
import test from "node:test";
import { notifyGrant, type LeadRecord } from "../src/notify.js";

const RECORD: LeadRecord = {
  type: "lead",
  source: "phone",
  client: "formula_jon",
  callId: "215932f9-24ff-4538-be09-96da408d74d3",
  from: "+447700900123",
  receivedAt: "2026-07-29T15:56:53.031Z",
  name: "Sam <Example>",
  phone: "+447700900123",
  preferred_time: "Tuesdays at 4 PM",
  message: "Complete beginner wanting automatic lessons.",
  notes: "new_enquiry",
  dualcontrol: "sent",
  details: [
    { key: "name", label: "Name", value: "Sam <Example>" },
    { key: "phone", label: "Phone number", value: "+447700900123" },
    { key: "lesson_type", label: "Lesson type (automatic or manual)", value: "automatic" },
    { key: "lesson_availability", label: "Lesson availability", value: "Tuesdays at 4 PM" },
    { key: "enquiry_type", label: "Enquiry type", value: "new enquiry" },
    { key: "message", label: "Message", value: "Complete beginner wanting automatic lessons." },
  ],
};

async function send(record: LeadRecord): Promise<{ text: string; html?: string; subject: string }> {
  const keys = ["EMAIL_WEBHOOK_URL", "NOTIFY_TO_EMAIL", "RESEND_API_KEY", "SMTP_HOST"] as const;
  const before = keys.map((key) => process.env[key]);
  process.env.EMAIL_WEBHOOK_URL = "https://example.test/mail";
  process.env.NOTIFY_TO_EMAIL = "owner@example.com";
  delete process.env.RESEND_API_KEY;
  delete process.env.SMTP_HOST;
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = String(init?.body);
    return new Response("ok");
  }) as typeof fetch;
  try {
    await notifyGrant(record);
  } finally {
    globalThis.fetch = original;
    keys.forEach((key, index) => {
      if (before[index] === undefined) delete process.env[key];
      else process.env[key] = before[index];
    });
  }
  return JSON.parse(body);
}

const count = (text: string, part: string) => text.split(part).length - 1;

test("a Formula Jon phone lead gains the designed layout and keeps its plain text", async () => {
  const mail = await send(RECORD);
  const html = mail.html ?? "";
  assert.match(html, /New lead/);
  assert.match(html, /Sam &lt;Example&gt;/);
  assert.doesNotMatch(html, /<Example>/);
  assert.match(html, /href="tel:\+447700900123"/);
  assert.match(html, /href="sms:\+447700900123"/);
  assert.match(html, /07700 900123/);
  assert.match(html, /29 July 2026 at 4:56pm/);
  assert.match(html, /Copied to DualControl/);
  assert.match(html, /Call reference 215932f9<\/td>/);
  assert.equal(count(html, "Complete beginner wanting automatic lessons."), 1);
  assert.equal(count(html, "Tuesdays at 4 PM"), 1);
  assert.match(html, />Lesson type<\/td><td[^>]*>Automatic</);
  assert.doesNotMatch(html, /new_enquiry|Theory test passed|Called from/);
  assert.equal(mail.subject, "Formula Jon call: new lead — Sam <Example>");
  assert.match(mail.text, /Received \(UTC\): 2026-07-29T15:56:53\.031Z/);
  assert.match(mail.text, /Notes: new_enquiry/);
});

test("a message is headed as one, and a different ringing number or availability is kept", async () => {
  const mail = await send({
    ...RECORD,
    type: "message",
    from: "+442079460000",
    preferred_time: "mornings",
    dualcontrol: undefined,
  });
  const html = mail.html ?? "";
  assert.match(html, /New message/);
  assert.match(html, /Called from/);
  assert.match(html, /Lesson availability/);
  assert.doesNotMatch(html, /DualControl/);
});

test("other emails stay plain text", async () => {
  for (const change of [{ client: undefined }, { client: "adi" }, { source: "website_chat" as const }]) {
    assert.equal((await send({ ...RECORD, ...change })).html, undefined);
  }
});
