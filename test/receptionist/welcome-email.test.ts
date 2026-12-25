import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/index.js";
import { requestApproval, runDryRunTestCall, welcomeEmail, welcomeOnTrial } from "../../src/receptionist/approval/flow.js";
import { insertClient, insertScriptVersion } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import type { ReceptionistMail } from "../../src/receptionist/runtime.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const PRIVACY = "https://drivingschoolsolutions.co.uk/privacy-policy/";
const TERMS = "https://drivingschoolsolutions.co.uk/terms-and-conditions/";

const SAMPLE = {
  school: "Alpha School",
  assistant: "Amber",
  number: "+441737301000",
  greeting: "Good morning. Thank you for calling Alpha School. I'm Amber, the AI receptionist.",
  plan: "Entry, £29.99 a month",
};

function assertSharedCopy(message: { text: string; html: string }): void {
  for (const body of [message.text, message.html]) {
    assert.match(body, /pupils/);
    assert.equal(/students/i.test(body), false, body);
    assert.equal(/billing email/i.test(body), false, body);
    assert.equal(/\p{Extended_Pictographic}/u.test(body), false, body);
  }
  assert.match(message.text, new RegExp(PRIVACY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(message.text, new RegExp(TERMS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(message.html, new RegExp(`<a href="${PRIVACY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">privacy policy</a>`));
  assert.match(message.html, new RegExp(`<a href="${TERMS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">terms and conditions</a>`));
}

test("a paid welcome email explains overage and the top-up links in minutes emails", () => {
  const message = welcomeEmail({ ...SAMPLE, trial: false });
  assert.equal(message.subject, "Your receptionist is ready, Alpha School");
  assert.match(message.text, /Your plan is Entry, £29\.99 a month/);
  assert.match(message.text, /extra minutes are counted at the plan rate unless you set a spending limit/);
  assert.match(message.text, /top-up link when you have used 80%/);
  assert.match(message.text, /when those minutes are used/);
  assert.equal(/free trial/i.test(message.text), false);
  assertSharedCopy(message);
});

test("a trial welcome email does not offer top-ups or overage during the trial", () => {
  const message = welcomeEmail({ ...SAMPLE, trial: true });
  assert.match(message.text, /You are on a free trial/);
  assert.match(message.text, /After the trial, your plan is Entry, £29\.99 a month/);
  assert.match(message.text, /trial includes 30 minutes/);
  assert.match(message.text, /takes a short message until the paid plan starts/);
  assert.match(message.text, /Top-up packs are not available during the trial/);
  assert.equal(/top-up link/i.test(message.text), false);
  assert.equal(/extra minutes are counted/i.test(message.text), false);
  assertSharedCopy(message);
});

test("welcome email HTML escapes school details", () => {
  const message = welcomeEmail({
    ...SAMPLE,
    school: `Alpha <School> & Co`,
    greeting: `Hello "pupil"`,
    trial: false,
  });
  assert.match(message.html, /Alpha &lt;School&gt; &amp; Co/);
  assert.match(message.html, /Hello &quot;pupil&quot;/);
  assert.equal(message.html.includes("<School>"), false);
});

test("an open card-backed trial is treated as a trial even if the clock has not moved", () => {
  const now = new Date("2026-06-20T09:00:00.000Z");
  assert.equal(
    welcomeOnTrial({
      trialEndsAt: new Date("2026-06-18T09:00:00.000Z"),
      trialCardRequired: true,
      trialConvertedAt: null,
      trialCancelledAt: null,
      now,
    }),
    true,
  );
  assert.equal(
    welcomeOnTrial({
      trialEndsAt: new Date("2026-06-27T09:00:00.000Z"),
      trialCardRequired: false,
      trialConvertedAt: null,
      trialCancelledAt: null,
      now,
    }),
    true,
  );
  assert.equal(
    welcomeOnTrial({
      trialEndsAt: null,
      trialCardRequired: false,
      trialConvertedAt: null,
      trialCancelledAt: null,
      now,
    }),
    false,
  );
  assert.equal(
    welcomeOnTrial({
      trialEndsAt: new Date("2026-06-27T09:00:00.000Z"),
      trialCardRequired: true,
      trialConvertedAt: new Date("2026-06-19T09:00:00.000Z"),
      trialCancelledAt: null,
      now,
    }),
    false,
  );
});

let serial = 8000;

async function readySchool(pool: Parameters<typeof insertClient>[0], trial: boolean): Promise<string> {
  serial += 1;
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: `sam-${serial}@alpha.test`,
    contactName: "Sam",
    schoolName: "Alpha School",
    assistantName: "Amber",
  });
  await transitionClient(pool, { clientId: id, to: "details_submitted", actor: "test" });
  await transitionClient(pool, { clientId: id, to: "provisioning", actor: "test" });
  await transitionClient(pool, { clientId: id, to: "testing", actor: "test" });
  await pool.query(
    `insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status) values ($1, $2, 'PN', 'B', 'active')`,
    [id, `+441737${serial}`],
  );
  await insertScriptVersion(pool, {
    clientId: id,
    greeting: "Good morning. Thank you for calling Alpha School. I'm Amber, the AI receptionist.",
    instructions: "fixed",
    keyterms: [],
    facts: {} as never,
  });
  if (trial) {
    await pool.query(
      `update clients set trial_card_required = true, trial_ends_at = $2, subscription_status = 'trialing' where id = $1`,
      [id, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)],
    );
  }
  return id;
}

async function approveAndCollect(pool: Parameters<typeof insertClient>[0], clientId: string): Promise<ReceptionistMail[]> {
  const now = new Date();
  await runDryRunTestCall(pool, clientId, now);
  const { token } = await requestApproval(pool, clientId, now);
  const key = testEncryptionKey();
  const mails: ReceptionistMail[] = [];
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
    const page = await fetch(`${base}/amber/approval?t=${encodeURIComponent(token)}`);
    const html = await page.text();
    const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
    const approved = await fetch(`${base}/amber/approval`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token, csrf, decision: "approved" }),
    });
    assert.equal(approved.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
  return mails;
}

test("approving a paid school sends the paid welcome email with legal links", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await readySchool(pool, false);
    const mails = await approveAndCollect(pool, id);
    const welcome = mails.find((mail) => mail.subject.includes("ready"));
    assert.ok(welcome);
    assert.match(welcome.text, /Your plan is Entry/);
    assert.match(welcome.text, /top-up link/);
    assert.equal(/billing email/i.test(welcome.text), false);
    assert.ok(welcome.html);
    assert.match(welcome.html ?? "", /privacy-policy/);
    assert.match(welcome.html ?? "", /terms-and-conditions/);
  });
});

test("approving a card-backed trial school sends the trial welcome email", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await readySchool(pool, true);
    const mails = await approveAndCollect(pool, id);
    const welcome = mails.find((mail) => mail.subject.includes("ready"));
    assert.ok(welcome);
    assert.match(welcome.text, /You are on a free trial/);
    assert.match(welcome.text, /Top-up packs are not available during the trial/);
    assert.equal(/billing email/i.test(welcome.text), false);
    assert.equal(/top-up link/i.test(welcome.text), false);
    assert.ok(welcome.html);
    assert.match(welcome.html ?? "", /href="https:\/\/drivingschoolsolutions.co.uk\/privacy-policy\/"/);
  });
});
