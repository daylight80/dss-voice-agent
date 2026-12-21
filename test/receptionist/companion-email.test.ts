import assert from "node:assert/strict";
import test from "node:test";
import { renderCallNotificationEmail } from "../../src/receptionist/companion/email.js";
import { isVoiceId } from "../../src/receptionist/companion/voices.js";

test("the 5-card call email escapes caller text and keeps Call and WhatsApp links", () => {
  const rendered = renderCallNotificationEmail({
    receptionistName: "Amber",
    schoolName: "Alpha Driving School",
    needsYouHeadline: `Call <script>alert(1)</script> back`,
    needsYouSummary: `Pupil said "book me in" & bring a parent.`,
    phoneNumber: "+447700900123",
    callReason: "New enquiry",
    startedAt: new Date("2026-01-06T10:15:00.000Z"),
    summaryHeadline: "Lesson enquiry",
    summaryBody: "A pupil asked about automatic lessons in Reigate.",
    openInAmberUrl: "https://example.test/amber/app",
    viewCallUrl: "https://example.test/amber/app/calls/abc",
  });

  assert.match(rendered.html, /Amber by Driving School Solutions/);
  assert.match(rendered.html, /Alpha Driving School/);
  assert.match(rendered.html, /New Call Received/);
  assert.match(rendered.html, /NEEDS YOU · 1/);
  assert.match(rendered.html, /CALL DETAILS/);
  assert.match(rendered.html, /CALL SUMMARY/);
  assert.match(rendered.html, /View Call Details/);
  assert.match(rendered.html, /Open in AI Call Assist/);
  assert.match(rendered.html, /href="tel:\+447700900123"/);
  assert.match(rendered.html, /href="https:\/\/wa.me\/447700900123"/);
  assert.match(rendered.html, /#4786ee/);
  assert.match(rendered.html, /#22c55e/);
  assert.match(rendered.html, /prefers-color-scheme: dark/);
  assert.equal(rendered.html.includes("<script>alert(1)</script>"), false);
  assert.match(rendered.html, /Call &lt;script&gt;alert\(1\)&lt;\/script&gt; back/);
  assert.match(rendered.html, /Pupil said &quot;book me in&quot; &amp; bring a parent\./);
  assert.match(rendered.text, /UK Call Time:/);
  assert.match(rendered.text, /London/);
  assert.equal(rendered.html.includes("student"), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(rendered.html), false);
});

test("voice validation allows the current and future receptionist voices", () => {
  assert.equal(isVoiceId("eve"), true);
  assert.equal(isVoiceId("sal"), true);
  assert.equal(isVoiceId("rex"), true);
  assert.equal(isVoiceId("leo"), true);
  assert.equal(isVoiceId("ara"), true);
  assert.equal(isVoiceId("luna"), false);
});
