import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import { emailTransportLabel, hasEmailConfigured } from "../src/config.js";
import { deliverEmail } from "../src/notify.js";
import { resendFromEmail, sendViaResend } from "../src/resend.js";
import { defaultStripeMail } from "../src/receptionist/stripe/handle.js";

const MAIL_ENV = [
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "NOTIFY_FROM_EMAIL",
  "NOTIFY_TO_EMAIL",
  "EMAIL_WEBHOOK_URL",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "RECEPTIONIST_NOTIFY_FROM_EMAIL",
  "RECEPTIONIST_EMAIL_WEBHOOK_URL",
  "RECEPTIONIST_SMTP_HOST",
] as const;

function remember(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const name of MAIL_ENV) saved[name] = process.env[name];
  return saved;
}

function restore(saved: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function clearMailEnv(): void {
  for (const name of MAIL_ENV) delete process.env[name];
}

test("Resend is selected when RESEND_API_KEY is set, and the request carries the expected fields", async () => {
  const saved = remember();
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  clearMailEnv();
  process.env.RESEND_API_KEY = "  re_test_key_never_log  ";
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";
  process.env.NOTIFY_TO_EMAIL = "grant@example.test";
  process.env.SMTP_HOST = "smtp.example.test";

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
  }) as typeof fetch;

  const smtp = test.mock.method(nodemailer, "createTransport", () => {
    throw new Error("SMTP should not be used when Resend is configured");
  });

  try {
    const sent = await deliverEmail({
      business: "receptionist",
      to: "school@example.test",
      subject: "Your Amber sign-in link",
      html: "<p>Open the link</p>",
      text: "Open the link",
      replyTo: "help@example.test",
      cc: "office@example.test",
      bcc: "grant@example.test",
      record: { type: "companion_signin" },
      logContext: { type: "companion_signin" },
    });
    assert.equal(sent.emailed, true);
    assert.match(sent.detail, /Resend to school@example.test/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://api.resend.com/emails");
    assert.equal(calls[0]?.headers.get("Authorization"), "Bearer re_test_key_never_log");
    assert.equal(calls[0]?.headers.get("Content-Type"), "application/json");
    assert.equal(calls[0]?.body.from, "amber@example.test");
    assert.equal(calls[0]?.body.to, "school@example.test");
    assert.equal(calls[0]?.body.subject, "Your Amber sign-in link");
    assert.match(String(calls[0]?.body.html), /Website-Logo[\s\S]*<p>Open the link<\/p>[\s\S]*Company number/);
    assert.equal(calls[0]?.body.text, "Open the link");
    assert.equal(calls[0]?.body.reply_to, "help@example.test");
    assert.equal(calls[0]?.body.cc, "office@example.test");
    assert.equal(calls[0]?.body.bcc, "grant@example.test");
    assert.equal(JSON.stringify(calls[0]?.body).includes("re_test_key_never_log"), false);
    assert.equal(emailTransportLabel(), "Resend");
    assert.equal(hasEmailConfigured(), true);

    await deliverEmail({
      business: "receptionist",
      to: ["one@example.test", "two@example.test"],
      subject: "Admin alert",
      text: "Provisioning stopped",
      html: "<p>Provisioning stopped</p>",
      from: "Amber <reception@example.test>",
      record: { type: "admin_alert" },
      logContext: { type: "admin_alert" },
    });
    await defaultStripeMail({
      to: "admin@example.test",
      subject: "Onboarding submitted",
      text: "A school submitted set-up details",
      from: "Amber <reception@example.test>",
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1]?.body.to, ["one@example.test", "two@example.test"]);
    assert.equal(calls[1]?.body.from, "Amber <reception@example.test>");
    assert.equal(calls[1]?.body.subject, "Admin alert");
    assert.match(String(calls[1]?.body.html), /<p>Provisioning stopped<\/p>[\s\S]*Company number/);
    assert.equal(calls[1]?.body.text, "Provisioning stopped");
    assert.equal(calls[2]?.body.to, "admin@example.test");
    assert.equal(calls[2]?.body.from, "Amber <reception@example.test>");
  } finally {
    smtp.mock.restore();
    globalThis.fetch = originalFetch;
    restore(saved);
  }
});

test("Resend throws a descriptive error on a non-2xx response", async () => {
  const saved = remember();
  const originalFetch = globalThis.fetch;
  clearMailEnv();
  process.env.RESEND_API_KEY = "re_test_key_never_log";
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: "Invalid `from` field" }), { status: 422 })) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        deliverEmail({
          business: "receptionist",
          to: "school@example.test",
          subject: "Hello",
          text: "Body",
          record: { type: "amber_billing" },
          logContext: { type: "amber_billing" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Resend request failed: 422/);
        assert.match(err.message, /Invalid `from` field/);
        assert.equal(err.message.includes("re_test_key_never_log"), false);
        return true;
      },
    );

    await assert.rejects(
      () =>
        sendViaResend({
          from: "amber@example.test",
          to: "school@example.test",
          subject: "Hello",
          text: "Body",
        }),
      /Resend request failed: 422 Invalid `from` field/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restore(saved);
  }
});

test("SMTP is used when RESEND_API_KEY is unset", async () => {
  const saved = remember();
  clearMailEnv();
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";
  process.env.NOTIFY_TO_EMAIL = "grant@example.test";
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_SECURE = "false";
  process.env.SMTP_USER = "smtp-user";
  process.env.SMTP_PASS = "smtp-pass";

  const sent: Array<Record<string, unknown>> = [];
  const transports: Array<Record<string, unknown>> = [];
  const mocked = test.mock.method(nodemailer, "createTransport", (options: Record<string, unknown>) => {
    transports.push(options);
    return {
      sendMail: async (message: Record<string, unknown>) => {
        sent.push(message);
      },
    } as ReturnType<typeof nodemailer.createTransport>;
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("fetch should not run for SMTP");
  }) as typeof fetch;

  try {
    const result = await deliverEmail({
      business: "receptionist",
      to: "school@example.test",
      subject: "Your Amber sign-in link",
      text: "Open the link",
      html: "<p>Open the link</p>",
      bcc: "grant@example.test",
      record: { type: "companion_signin" },
      logContext: { type: "companion_signin" },
    });
    assert.equal(result.emailed, true);
    assert.equal(result.detail, "SMTP to school@example.test bcc grant@example.test");
    assert.equal(transports[0]?.host, "smtp.example.test");
    assert.equal(sent[0]?.from, "amber@example.test");
    assert.equal(sent[0]?.to, "school@example.test");
    assert.equal(sent[0]?.subject, "Your Amber sign-in link");
    assert.equal(sent[0]?.text, "Open the link");
    assert.match(String(sent[0]?.html), /Website-Logo[\s\S]*<p>Open the link<\/p>[\s\S]*Company number/);
    assert.equal(sent[0]?.bcc, "grant@example.test");
    assert.equal(emailTransportLabel(), "SMTP");
  } finally {
    mocked.mock.restore();
    globalThis.fetch = originalFetch;
    restore(saved);
  }
});

test("a blank RESEND_API_KEY falls back to SMTP", async () => {
  const saved = remember();
  clearMailEnv();
  process.env.RESEND_API_KEY = "   ";
  process.env.NOTIFY_FROM_EMAIL = "amber@example.test";
  process.env.SMTP_HOST = "smtp.example.test";

  const sent: Array<Record<string, unknown>> = [];
  const mocked = test.mock.method(nodemailer, "createTransport", () => {
    return {
      sendMail: async (message: Record<string, unknown>) => {
        sent.push(message);
      },
    } as ReturnType<typeof nodemailer.createTransport>;
  });

  try {
    const result = await deliverEmail({
      to: "school@example.test",
      subject: "Hello",
      text: "Body",
      record: { type: "lead" },
      logContext: { type: "lead" },
    });
    assert.equal(result.detail, "SMTP to school@example.test");
    assert.equal(sent.length, 1);
  } finally {
    mocked.mock.restore();
    restore(saved);
  }
});

test("RESEND_FROM_EMAIL wins over NOTIFY_FROM_EMAIL, and NOTIFY_FROM_EMAIL is the fallback", async () => {
  const saved = remember();
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  clearMailEnv();
  process.env.RESEND_API_KEY = "re_test_key_never_log";
  process.env.NOTIFY_FROM_EMAIL = "notify@example.test";

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  try {
    assert.equal(resendFromEmail("notify@example.test"), "notify@example.test");
    await deliverEmail({
      business: "receptionist",
      to: "school@example.test",
      subject: "Fallback sender",
      text: "Body",
      record: { type: "amber_billing" },
      logContext: { type: "amber_billing" },
    });
    assert.equal(bodies[0]?.from, "notify@example.test");

    process.env.RESEND_FROM_EMAIL = "Amber <resend@example.test>";
    assert.equal(resendFromEmail("notify@example.test"), "Amber <resend@example.test>");
    await deliverEmail({
      business: "receptionist",
      to: "school@example.test",
      subject: "Resend sender",
      text: "Body",
      record: { type: "amber_billing" },
      logContext: { type: "amber_billing" },
    });
    assert.equal(bodies[1]?.from, "Amber <resend@example.test>");

    process.env.RECEPTIONIST_NOTIFY_FROM_EMAIL = "reception@example.test";
    delete process.env.RESEND_FROM_EMAIL;
    await deliverEmail({
      business: "receptionist",
      to: "school@example.test",
      subject: "Business sender",
      text: "Body",
      record: { type: "amber_billing" },
      logContext: { type: "amber_billing" },
    });
    assert.equal(bodies[2]?.from, "reception@example.test");
  } finally {
    globalThis.fetch = originalFetch;
    restore(saved);
  }
});

test("AI Call Assist's own sender wins over the shared Resend sender; the other lines keep theirs", async () => {
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  const from: unknown[] = [];
  process.env.RESEND_API_KEY = "re_test";
  process.env.RESEND_FROM_EMAIL = "shared@example.test";
  process.env.RECEPTIONIST_NOTIFY_FROM_EMAIL = "AI Call Assist <assist@example.test>";
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    from.push((JSON.parse(String(init?.body)) as { from: string }).from);
    return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  }) as typeof fetch;
  try {
    for (const business of ["receptionist", "dss"] as const) {
      await deliverEmail({ business, to: "school@example.test", subject: "s", text: "t", record: { type: "companion_signin" }, logContext: {} });
    }
    assert.deepEqual(from, ["AI Call Assist <assist@example.test>", "shared@example.test"]);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = saved;
  }
});
