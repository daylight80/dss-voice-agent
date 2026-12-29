import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { upsertCallTranscript } from "../../src/receptionist/companion/transcripts.js";
import { sendDueWeeklySummaries, summaryWindow, unsubscribeUrlFor } from "../../src/receptionist/companion/weekly-summary.js";
import type { ReceptionistMail, ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// Monday 9 February 2026, 9am. London is on GMT.
const MONDAY_9AM = new Date("2026-02-09T09:00:00.000Z");

function setEnv(): () => void {
  const previous = { base: process.env.PUBLIC_BASE_URL, secret: process.env.SESSION_SECRET };
  process.env.PUBLIC_BASE_URL = "https://example.test";
  process.env.SESSION_SECRET = "weekly-summary-test-secret-0123456789";
  return () => {
    if (previous.base === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previous.base;
    if (previous.secret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = previous.secret;
  };
}

function mailbox() {
  const sent: ReceptionistMail[] = [];
  return { sent, send: async (message: ReceptionistMail) => void sent.push(message) };
}

async function seedSchool(pool: pg.Pool, email: string, enabled = true): Promise<string> {
  const facts = sampleFacts({ contact_email: email, school_name: "Alpha Driving", notify_emails: [email] });
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    facts,
    notifyEmails: facts.notify_emails,
    transferNumber: facts.transfer_number,
  });
  await pool.query("update clients set status = 'active', facts = $2::jsonb where id = $1", [id, JSON.stringify(facts)]);
  if (enabled) {
    await pool.query("update clients set weekly_summary_enabled_at = '2026-01-01T00:00:00Z' where id = $1", [id]);
  }
  return id;
}

async function saveCall(
  pool: pg.Pool,
  clientId: string,
  callSid: string,
  startedAt: string,
  outcome: "enquiry" | "out_of_hours_message" | "transferred" = "enquiry",
  label = "new",
): Promise<void> {
  const id = await upsertCallTranscript(pool, {
    clientId,
    callSid,
    callerNumber: "+447700900001",
    callReason: "New enquiry",
    outcome,
    needsYouHeadline: "Priya needs a call back about lessons",
    needsYouSummary: "A pupil asked about lessons.",
    summaryHeadline: "Lesson enquiry",
    summaryBody: "A pupil asked about lessons.",
    turns: [{ speaker: "caller", text: "Secret transcript words." }],
    dualcontrolSynced: false,
    startedAt: new Date(startedAt),
    durationSeconds: 60,
  });
  await pool.query("update call_transcripts set lead_label = $2, expires_at = '2027-01-01' where id = $1", [id, label]);
}

test("due on Mondays from 8am London, covering the seven days to 8am", () => {
  assert.equal(summaryWindow(new Date("2026-02-08T12:00:00Z")), null);
  assert.equal(summaryWindow(new Date("2026-02-09T07:59:00Z")), null);
  assert.equal(summaryWindow(new Date("2026-02-10T09:00:00Z")), null);
  assert.equal(summaryWindow(MONDAY_9AM)?.from.toISOString(), "2026-02-02T08:00:00.000Z");
  assert.equal(summaryWindow(MONDAY_9AM)?.to.toISOString(), "2026-02-09T08:00:00.000Z");
  // The week the clocks went forward is an hour short.
  const spring = summaryWindow(new Date("2026-03-30T07:00:00Z"));
  assert.equal(spring?.from.toISOString(), "2026-03-23T08:00:00.000Z");
  assert.equal(spring?.to.toISOString(), "2026-03-30T07:00:00.000Z");
});

test("off by default, then one email a week with counts only", { skip: databaseSkip }, async () => {
  const restore = setEnv();
  try {
    await withSchema(async (pool) => {
      await seedSchool(pool, "off@alpha.test", false);
      const school = await seedSchool(pool, "on@alpha.test");
      await saveCall(pool, school, "c1", "2026-02-03T10:00:00Z", "enquiry", "booked");
      await saveCall(pool, school, "c2", "2026-02-04T10:00:00Z");
      await saveCall(pool, school, "c3", "2026-02-05T10:00:00Z", "out_of_hours_message");
      await saveCall(pool, school, "c4", "2026-02-06T10:00:00Z", "transferred");
      await saveCall(pool, school, "old", "2026-02-01T10:00:00Z");

      const { sent, send } = mailbox();
      assert.equal((await sendDueWeeklySummaries(pool, MONDAY_9AM, send)).sent, 1);
      assert.equal((await sendDueWeeklySummaries(pool, new Date("2026-02-09T15:00:00Z"), send)).sent, 0);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, "on@alpha.test");
      for (const line of [
        "Calls answered: 4",
        "Enquiries: 2",
        "Messages: 1",
        "Transfers: 1",
        "Enquiries marked Booked: 1",
        "Enquiries still New: 1",
        "Minutes used this billing period: 0",
        "Minutes left: ",
        "Switch off this weekly email: https://example.test/amber/weekly-summary/off?t=",
      ]) {
        assert.ok(sent[0].text.includes(line), line);
      }
      assert.doesNotMatch(sent[0].text, /Priya|7700|Secret transcript/);

      // The next Monday had no calls, and still sends.
      assert.equal((await sendDueWeeklySummaries(pool, new Date("2026-02-16T09:00:00Z"), send)).sent, 1);
      assert.match(sent[1].text, /There were no calls this week/);
    });
  } finally {
    restore();
  }
});

test("a failed send is tried again", { skip: databaseSkip }, async () => {
  const restore = setEnv();
  try {
    await withSchema(async (pool) => {
      await seedSchool(pool, "on@alpha.test");
      const failed = await sendDueWeeklySummaries(pool, MONDAY_9AM, async () => {
        throw new Error("mail down");
      });
      assert.equal(failed.sent, 0);
      const { send } = mailbox();
      assert.equal((await sendDueWeeklySummaries(pool, MONDAY_9AM, send)).sent, 1);
    });
  } finally {
    restore();
  }
});

test("figures match the Calls list, the app switch works and the link switches it off", { skip: databaseSkip }, async () => {
  const restore = setEnv();
  resetCompanionLimitsForTests();
  try {
    await withSchema(async (pool) => {
      const school = await seedSchool(pool, "on@alpha.test", false);
      const runtime: ReceptionistRuntime = {
        enabled: true,
        pool,
        encryptionKey: testEncryptionKey(),
        now: () => MONDAY_9AM,
      };
      const server = createApp({ receptionist: runtime }).listen(0, "127.0.0.1");
      try {
        await new Promise((resolve) => server.once("listening", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const link = await issueCompanionLink(pool, school, MONDAY_9AM);
        const verified = await fetch(`${base}/api/amber/auth/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "on@alpha.test", code: link.code }),
        });
        const { token } = (await verified.json()) as { token: string };
        const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
        const enabled = async () =>
          ((await (await fetch(`${base}/api/amber/me`, { headers })).json()) as {
            notifications: { weekly_summary_enabled: boolean };
          }).notifications.weekly_summary_enabled;

        assert.equal(await enabled(), false);
        const patched = await fetch(`${base}/api/amber/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ weekly_summary_enabled: true }),
        });
        assert.equal(patched.status, 200);
        assert.equal(await enabled(), true);
        await pool.query("update clients set weekly_summary_enabled_at = '2026-01-01' where id = $1", [school]);

        await saveCall(pool, school, "c1", "2026-02-03T10:00:00Z", "enquiry", "booked");
        await saveCall(pool, school, "c2", "2026-02-04T10:00:00Z", "out_of_hours_message");
        await saveCall(pool, school, "old", "2026-01-20T10:00:00Z");
        const listed = (await (await fetch(`${base}/api/amber/calls`, { headers })).json()) as {
          calls: Array<{ started_at: string; outcome: string }>;
        };
        const window = summaryWindow(MONDAY_9AM)!;
        const inWeek = listed.calls.filter(
          (call) => new Date(call.started_at) >= window.from && new Date(call.started_at) < window.to,
        );
        const { sent, send } = mailbox();
        await sendDueWeeklySummaries(pool, MONDAY_9AM, send);
        assert.ok(sent[0].text.includes(`Calls answered: ${inWeek.length}\n`));
        assert.ok(sent[0].text.includes(`Enquiries: ${inWeek.filter((c) => c.outcome === "enquiry").length}\n`));

        const off = new URL(sent[0].text.match(/https:\/\/example\.test\S+/)![0]);
        const offUrl = `${base}${off.pathname}${off.search}`;
        const opened = await fetch(offUrl);
        assert.equal(opened.status, 200);
        assert.equal(await enabled(), true, "opening the link changes nothing");
        assert.equal((await fetch(`${offUrl}x`, { method: "POST" })).status, 400);
        assert.equal((await fetch(offUrl, { method: "POST" })).status, 200);
        assert.equal(await enabled(), false);
      } finally {
        server.close();
      }
    });
  } finally {
    restore();
  }
});

test("the footer unsubscribe link is only made when one school has the address", { skip: databaseSkip }, async () => {
  const restore = setEnv();
  try {
    await withSchema(async (pool) => {
      const id = await seedSchool(pool, "one@example.test");
      assert.match((await unsubscribeUrlFor(pool, "ONE@example.test")) ?? "", new RegExp(`/amber/weekly-summary/off\\?t=${id}\\.`));
      assert.equal(await unsubscribeUrlFor(pool, "nobody@example.test"), undefined);
      await seedSchool(pool, "two@example.test");
      await pool.query("update clients set notify_emails = '{one@example.test}' where contact_email = 'two@example.test'");
      assert.equal(await unsubscribeUrlFor(pool, "one@example.test"), undefined);
    });
  } finally {
    restore();
  }
});
