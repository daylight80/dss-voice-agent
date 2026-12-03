import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createMagicLink } from "../../src/receptionist/approval/tokens.js";
import { createApp } from "../../src/index.js";
import type { SendEmail } from "../../src/receptionist/calls/usage.js";
import { billingConfig } from "../../src/receptionist/config.js";
import { decryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import type { Pool } from "../../src/receptionist/db/pool.js";
import { parseDraft, readDraft } from "../../src/receptionist/onboarding/form.js";
import { html } from "../../src/receptionist/web/html.js";
import { inFreshSchema, skip } from "./helpers/db.js";

const NOW = new Date("2027-01-15T12:00:00Z");
const KEY = crypto.randomBytes(32);

const good = {
  school_name: "Oak Driving School",
  contact_name: "Sam Smith",
  contact_email: "sam@example.test",
  assistant_name: "Poppy",
  areas: "Sutton\nCheam",
  lesson_manual: "yes",
  price_label_0: "Single lesson",
  price_amount_0: "£38.50",
  open_monday: "09:00",
  close_monday: "17:00",
  transfer_number: "07700 900123",
  faq_q_0: "Do you teach nervous pupils?",
  faq_a_0: "Yes, we do.",
  website: "www.example.test",
  terms: "yes",
};

test("what was typed becomes clean details, with sensible defaults", () => {
  const { errors, details } = parseDraft(readDraft(good), []);
  assert.deepEqual(errors, {});
  assert.equal(details!.transferNumber, "+447700900123");
  assert.deepEqual(details!.notifyEmails, ["sam@example.test"]);
  assert.deepEqual(details!.facts.areas, ["Sutton", "Cheam"]);
  assert.deepEqual(details!.facts.prices, [{ label: "Single lesson", amountPence: 3850 }]);
  assert.deepEqual(details!.facts.hours.monday, { open: "09:00", close: "17:00" });
  assert.equal(details!.facts.hours.sunday, null);
  assert.equal(details!.facts.website, "https://www.example.test");
});

test("each wrong entry is reported against its own field", () => {
  const { errors, details } = parseDraft(readDraft({
    ...good,
    assistant_name: "Alexa",
    contact_email: "sam",
    areas: "",
    price_amount_0: "lots",
    close_monday: "08:00",
    open_tuesday: "09:00",
    transfer_number: "09098 790000",
    notify_emails: "sam@example.test, nope",
    faq_a_0: "",
    faq_q_1: "x".repeat(201),
    website: "not a link",
    terms: "",
  }), []);
  assert.equal(details, undefined);
  assert.deepEqual(Object.keys(errors).sort(), [
    "areas", "assistant_name", "contact_email", "faq_a_0", "faq_a_1", "faq_q_1", "notify_emails",
    "open_monday", "open_tuesday", "price_amount_0", "terms", "transfer_number", "website",
  ]);
  assert.match(parseDraft(readDraft(good), ["+447700900123"]).errors.transfer_number, /not your receptionist/);
});

test("interpolated values are escaped", () => {
  assert.equal(html`<p title="${'"><script>'}">${["<b>", html`<i></i>`]}</p>`.value,
    '<p title="&quot;&gt;&lt;script&gt;">&lt;b&gt;<i></i></p>');
});

async function withApp(fn: (url: string, pool: Pool, sent: Parameters<SendEmail>[0][]) => Promise<void>) {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const sent: Parameters<SendEmail>[0][] = [];
    const billing = billingConfig({
      STRIPE_SECRET_KEY: "x",
      STRIPE_WEBHOOK_SECRET: "x",
      STRIPE_PRICE_ENTRY: "a",
      STRIPE_PRICE_PLAN200: "b",
      STRIPE_PRICE_PLAN300: "c",
      PUBLIC_BASE_URL: "https://amber.example.test",
      APPROVAL_SIGNING_SECRET: crypto.randomBytes(32).toString("hex"),
      SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
      WP_THANK_YOU_URL: "https://site.example.test/thanks/",
      NOTIFY_TO_EMAIL: "agency@example.test",
    });
    const sendEmail: SendEmail = async (message) => (sent.push(message), true);
    const app = createApp({
      receptionist: {
        pool,
        encryptionKey: KEY,
        calls: {},
        sendEmail,
        billing: { pool, stripe: {} as never, sendEmail, billing, now: () => NOW },
      } as never,
    });
    const server = app.listen(0);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, pool, sent);
    } finally {
      server.close();
    }
  });
}

const post = (url: string, body: Record<string, string>, cookie = "") =>
  fetch(url, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams(body) });
const hidden = (page: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)![1];

test("a link works once, and the form leads through review to submit", { skip }, async () => {
  await withApp(async (url, pool, sent) => {
    const id = (await pool.query(
      "insert into clients (plan, contact_email) values ('entry', 'buyer@example.test') returning id",
    )).rows[0].id;
    const token = await createMagicLink(pool, id, "onboarding", new Date(NOW.getTime() + 60_000));
    const expired = await createMagicLink(pool, id, "onboarding", new Date(NOW.getTime() - 1));

    assert.equal((await fetch(`${url}/amber/onboarding`)).status, 401);
    assert.equal((await post(`${url}/amber/magic`, { t: expired })).status, 401);
    // Fetching the link, as an email scanner would, does not use it up.
    for (let i = 0; i < 2; i++) assert.equal((await fetch(`${url}/amber/magic?t=${token}`)).status, 200);
    const opened = await post(`${url}/amber/magic`, { t: token });
    assert.deepEqual([opened.status, opened.headers.get("location")], [303, "/amber/onboarding"]);
    const cookie = opened.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await post(`${url}/amber/magic`, { t: token })).status, 401);
    assert.equal((await post(`${url}/amber/magic`, { t: token }, cookie)).status, 303);
    assert.equal((await fetch(`${url}/amber/onboarding`, { headers: { cookie: `${cookie}x` } })).status, 401);

    const get = (path: string) => fetch(`${url}${path}`, { headers: { cookie }, redirect: "manual" });
    const first = await get("/amber/onboarding");
    const policy = first.headers.get("content-security-policy")!;
    assert.match(policy, /default-src 'none'/);
    const page = await first.text();
    assert.match(page, /value="buyer@example\.test"/);
    assert.match(page, /AI receptionist/);
    assert.doesNotMatch(page, /(src|href)="https?:/);
    // Every field a person can fill in has a label.
    for (const [, fieldId] of page.matchAll(/<(?:input|textarea)(?![^>]*type="(?:hidden|time|checkbox)")[^>]* id="([^"]+)"/g)) {
      assert.ok(page.includes(`<label for="${fieldId}">`), fieldId);
    }
    const csrf = hidden(page, "csrf");

    assert.equal((await post(`${url}/amber/onboarding`, { ...good, csrf: "wrong" }, cookie)).status, 403);
    const bad = await post(`${url}/amber/onboarding`,
      { ...good, csrf, assistant_name: "Alexa", areas: "<script>alert(1)</script>" }, cookie);
    assert.equal(bad.status, 422);
    const badPage = await bad.text();
    assert.match(badPage, /choose a different name/);
    assert.ok(badPage.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!badPage.includes("<script>alert"));
    assert.ok(badPage.includes('value="Oak Driving School"'));

    const saved = await post(`${url}/amber/onboarding`, { ...good, csrf, dualcontrol_key: "form-key-1" }, cookie);
    assert.deepEqual([saved.status, saved.headers.get("location")], [303, "/amber/onboarding/review"]);
    const stored = (await pool.query("select draft, dualcontrol_form_key_enc as key from clients")).rows[0];
    assert.equal(decryptSecret(stored.key, KEY), "form-key-1");
    assert.ok(!JSON.stringify(stored.draft).includes("form-key-1"));

    const reviewResponse = await get("/amber/onboarding/review");
    assert.match(reviewResponse.headers.get("content-security-policy")!, /form-action 'self' https:\/\/site\.example\.test/);
    const review = await reviewResponse.text();
    for (const shown of ["Oak Driving School", "+447700900123", "Single lesson: £38.50", "No set-up fee, no VAT", "£24.99"]) {
      assert.ok(review.includes(shown), shown);
    }
    assert.ok(!review.includes("form-key-1"));

    // A review that no longer matches what is saved is shown again, not submitted.
    const stale = await post(`${url}/amber/onboarding/submit`, { csrf, seen: "old" }, cookie);
    assert.equal(stale.headers.get("location"), "/amber/onboarding/review");
    const submitted = await post(`${url}/amber/onboarding/submit`, { csrf, seen: hidden(review, "seen") }, cookie);
    assert.deepEqual([submitted.status, submitted.headers.get("location")], [303, "https://site.example.test/thanks/"]);

    const client = (await pool.query("select * from clients")).rows[0];
    assert.equal(client.status, "details_submitted");
    assert.equal(client.assistant_name, "Poppy");
    assert.deepEqual(client.terms_accepted_at, NOW);
    assert.deepEqual(client.facts.areas, ["Sutton", "Cheam"]);
    // One confirmation to the school, one notice to the agency.
    assert.deepEqual(sent.map((m) => [m.to, m.subject]), [
      [client.contact_email, "We have your details"],
      ["agency@example.test", "Amber: details submitted"],
    ]);
    assert.match(await (await get("/amber/onboarding")).text(), /We have your details/);
  });
});
