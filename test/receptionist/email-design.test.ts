import assert from "node:assert/strict";
import test from "node:test";
import { brandedHtml, setUnsubscribeLookup } from "../../src/receptionist/email-design.js";

process.env.ADMIN_EMAIL = "owner@example.test";

test("a plain school email gets the logo, heading, buttons and footer", async () => {
  setUnsubscribeLookup(async () => "https://app.example.test/off?t=abc&x=1");
  const html = await brandedHtml({
    to: "school@example.test",
    subject: "Payment failed for A<B School",
    text: "A payment did not go through.\n\nUpdate the card:\n\nhttps://app.example.test/card?t=1&p=2",
  });
  assert.ok(html);
  assert.match(html, /Website-Logo\.png/);
  assert.match(html, /<h1[^>]*>Payment failed for A&lt;B School<\/h1>/);
  assert.match(html, /href="https:\/\/app\.example\.test\/card\?t=1&amp;p=2"[^>]*>Update your card<\/a>/);
  assert.match(html, /Company number 17570778/);
  assert.match(html, /privacy-policy\//);
  assert.match(html, /terms-and-conditions\//);
  assert.match(html, /href="https:\/\/app\.example\.test\/off\?t=abc&amp;x=1"[^>]*>Unsubscribe from weekly summary/);
  assert.doesNotMatch(html, /10 Waterloo Road/);
});

test("a sign-in code is shown large, and there is no unsubscribe link when the school is not known", async () => {
  setUnsubscribeLookup(async () => {
    throw new Error("database is down");
  });
  const html = await brandedHtml({ to: "a@example.test", subject: "Code", text: "Enter this code within 15 minutes: 123456" });
  assert.match(html ?? "", /font-size:32px[^>]*>123456</);
  assert.doesNotMatch(html ?? "", /Unsubscribe/);
});

test("the call alert and the welcome email keep their own content inside the design", async () => {
  setUnsubscribeLookup(async () => undefined);
  const alert = await brandedHtml({ to: "a@example.test", subject: "New call", text: "x", html: '<body>\n  <div class="wrap">\n    <div class="card">CALL DETAILS</div>\n  </div>\n</body>' });
  assert.match(alert ?? "", /Website-Logo[\s\S]*CALL DETAILS[\s\S]*Company number/);
  const welcome = await brandedHtml({ to: "a@example.test", subject: "Ready", text: "x", html: '<html><body>\n<p><a href="https://x.test/p">privacy policy</a></p>\n</body></html>' });
  assert.match(welcome ?? "", /Website-Logo[\s\S]*<a href="https:\/\/x\.test\/p">privacy policy<\/a>[\s\S]*Company number/);
});

test("emails that only go to the owner stay as they are", async () => {
  assert.equal(await brandedHtml({ to: "Owner@example.test", subject: "Payment failed: X", text: "x" }), undefined);
});
