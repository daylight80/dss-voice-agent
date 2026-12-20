import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { newToken } from "../../src/receptionist/tokens.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

test("onboarding uses a one-time link, escapes input, and submits to the thank-you page", { skip: databaseSkip }, async () => {
  const savedThankYou = process.env.WP_THANK_YOU_URL;
  const savedAdmin = process.env.ADMIN_EMAIL;
  process.env.WP_THANK_YOU_URL = "https://example.test/thank-you";
  process.env.ADMIN_EMAIL = "grant@example.test";
  try {
    await withSchema(async (pool) => {
      const key = testEncryptionKey();
      const clientId = await insertClient(pool, {
        plan: "entry",
        contactEmail: "sam@alpha.test",
        contactName: "Sam",
      });
      const { token, hash } = newToken();
      await pool.query(
        "insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'onboarding', $2, now() + interval '1 day')",
        [clientId, hash],
      );
      const stored = await pool.query<{ token_hash: string }>("select token_hash from magic_links");
      assert.equal(stored.rows.some((row) => row.token_hash === token), false);

      const mails: Array<{ to: string; subject: string; text: string }> = [];
      const app = createApp({
        receptionist: {
          enabled: true,
          pool,
          encryptionKey: key,
          sendMail: async (message) => {
            mails.push(message);
          },
        },
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      try {
        const first = await fetch(`${base}/amber/magic?t=${encodeURIComponent(token)}`, { redirect: "manual" });
        assert.equal(first.status, 302);
        const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0];
        assert.match(cookie, /amber_session=/);
        const again = await fetch(`${base}/amber/magic?t=${encodeURIComponent(token)}`);
        assert.equal(again.status, 400);

        const website = await fetch(`${base}/amber/onboarding/website`, { headers: { cookie } });
        const websiteHtml = await website.text();
        assert.equal(website.status, 200);
        assert.match(website.headers.get("content-security-policy") ?? "", /font-src 'self'/);
        assert.match(websiteHtml, /\/amber\/static\/amber.css/);
        assert.equal(websiteHtml.includes("fonts.googleapis.com"), false);
        const css = await fetch(`${base}/amber/static/amber.css`);
        const font = await fetch(`${base}/amber/static/urbanist-latin-400-normal.woff2`);
        assert.equal(css.status, 200);
        assert.match(await css.text(), /urbanist-latin-400-normal.woff2/);
        assert.equal(font.status, 200);
        assert.match(websiteHtml, /<label for="website_url">/);
        assert.match(websiteHtml, /pupils/);
        assert.match(websiteHtml, /Pro or Franchise/);
        const csrf = websiteHtml.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

        const skipped = await fetch(`${base}/amber/onboarding/website`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, choice: "skip", gbp_url: "https://maps.example/place" }),
          redirect: "manual",
        });
        assert.equal(skipped.status, 303);

        const detailsPage = await fetch(`${base}/amber/onboarding`, { headers: { cookie } });
        const detailsHtml = await detailsPage.text();
        assert.equal(detailsPage.status, 200);
        assert.match(detailsHtml, /<label for="contact_mobile">Mobile number<\/label>/);

        const hostile = "<script>alert(1)</script>";
        const form = new URLSearchParams({
          csrf,
          go: "review",
          school_name: hostile,
          contact_name: "Sam",
          contact_email: "sam@alpha.test",
          contact_mobile: "07700900123",
          assistant_name: "Amber",
          areas: "Reigate",
          lesson_manual: "yes",
          notify_emails: "sam@alpha.test",
          price_label: "Manual lesson",
          price_amount: "40",
        });
        for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"]) {
          form.set(`open_${day}`, "09:00");
          form.set(`close_${day}`, "17:00");
        }
        form.set("closed_saturday", "yes");
        form.set("closed_sunday", "yes");
        const bad = new URLSearchParams(form);
        bad.set("assistant_name", "1");
        const invalid = await fetch(`${base}/amber/onboarding`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: bad,
        });
        const invalidHtml = await invalid.text();
        assert.equal(invalid.status, 200);
        assert.match(invalidHtml, /2 to 20 letters/);
        assert.match(invalidHtml, /Reigate/);

        const posted = await fetch(`${base}/amber/onboarding`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: form,
          redirect: "manual",
        });
        assert.equal(posted.status, 303);
        const review = await fetch(`${base}/amber/onboarding/review`, { headers: { cookie } });
        const reviewHtml = await review.text();
        assert.match(reviewHtml, /AI receptionist/);
        assert.match(reviewHtml, /no set-up fee/);
        assert.match(reviewHtml, /£40.00/);
        assert.match(reviewHtml, /Mobile number: 07700900123/);
        assert.match(reviewHtml, /Google Business Profile: https:\/\/maps.example\/place/);
        assert.match(reviewHtml, /Website: Not provided/);
        assert.equal(reviewHtml.includes(hostile), false);
        assert.match(reviewHtml, /&lt;script&gt;/);

        const done = await fetch(`${base}/amber/onboarding/submit`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, prices_confirmed: "yes", terms_accepted: "yes" }),
          redirect: "manual",
        });
        assert.equal(done.status, 303);
        assert.equal(done.headers.get("location"), "https://example.test/thank-you");
        const status = await pool.query<{ status: string }>("select status from clients where id = $1", [clientId]);
        assert.equal(status.rows[0].status, "awaiting_approval");
        const submitted = await pool.query(
          "select 1 from audit_log where client_id = $1 and action = 'status_transition' and meta->>'to' = 'details_submitted'",
          [clientId],
        );
        assert.equal(submitted.rowCount, 1);
        const number = await pool.query<{ e164: string }>("select e164 from client_numbers where client_id = $1 and status = 'active'", [clientId]);
        assert.notEqual(number.rows[0]?.e164, "+442081941993");
        const gbp = await pool.query<{ gbp_url: string; contact_mobile: string }>(
          "select gbp_url, contact_mobile from clients where id = $1",
          [clientId],
        );
        assert.equal(gbp.rows[0].gbp_url, "https://maps.example/place");
        assert.equal(gbp.rows[0].contact_mobile, "+447700900123");
        const submittedMail = mails.find((mail) => mail.subject === "Amber set-up details submitted");
        assert.ok(submittedMail);
        assert.equal(submittedMail.to, "grant@example.test");
        assert.match(submittedMail.text, /Client's name: Sam/);
        assert.match(submittedMail.text, /Driving school name: /);
        assert.match(submittedMail.text, /Mobile number: \+447700900123/);
        assert.match(submittedMail.text, /Email address: sam@alpha.test/);
        assert.match(submittedMail.text, /Website: Not provided/);
        assert.match(submittedMail.text, /Google Business Profile: https:\/\/maps.example\/place/);
        const approvalMail = mails.find((mail) => mail.subject === "Please approve a new receptionist");
        assert.ok(approvalMail);
        assert.match(approvalMail.text, /Client's name: Sam/);
        assert.match(approvalMail.text, /Mobile number: \+447700900123/);
        assert.match(approvalMail.text, /Email address: sam@alpha.test/);
        assert.match(approvalMail.text, /Website: Not provided/);
        assert.match(approvalMail.text, /Google Business Profile: https:\/\/maps.example\/place/);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    if (savedThankYou === undefined) delete process.env.WP_THANK_YOU_URL;
    else process.env.WP_THANK_YOU_URL = savedThankYou;
    if (savedAdmin === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = savedAdmin;
  }
});
