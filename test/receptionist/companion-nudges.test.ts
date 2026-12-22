import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { londonHour, sendDueNudges, withinNudgeHours } from "../../src/receptionist/companion/nudges.js";
import { upsertCallTranscript } from "../../src/receptionist/companion/transcripts.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

// January, so London time equals UTC and the hours below are easy to read.
const START = new Date("2026-01-06T09:00:00.000Z");
const THREE_HOURS_LATER = new Date("2026-01-06T12:00:00.000Z");

type Sent = { to: string; title: string; body: string; data: Record<string, string> };

function pushRecorder(): { fetchImpl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    sent.push(...(JSON.parse(String(init?.body)) as Sent[]));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

async function seedSchool(pool: pg.Pool, email = "sam@alpha.test", nudges = true): Promise<string> {
  const facts = sampleFacts({ contact_email: email, school_name: `School ${email}`, notify_emails: [email] });
  const id = await insertClient(pool, {
    plan: "entry",
    contactEmail: facts.contact_email,
    schoolName: facts.school_name,
    assistantName: facts.assistant_name,
    facts,
    notifyEmails: facts.notify_emails,
    transferNumber: facts.transfer_number,
  });
  await pool.query("update clients set status = 'active', facts = $2::jsonb, push_notifications_enabled = true where id = $1", [
    id,
    JSON.stringify(facts),
  ]);
  if (nudges) await pool.query("update clients set callback_nudges_enabled_at = $2 where id = $1", [id, new Date("2026-01-01T00:00:00Z")]);
  await pool.query("insert into client_push_tokens (client_id, expo_push_token, platform) values ($1, $2, 'android')", [
    id,
    `ExponentPushToken[${email}]`,
  ]);
  return id;
}

async function saveCall(
  pool: pg.Pool,
  clientId: string,
  callSid: string,
  input: { outcome?: "enquiry" | "out_of_hours_message" | "transferred" | "other"; startedAt?: Date; caller?: string } = {},
): Promise<string> {
  return upsertCallTranscript(pool, {
    clientId,
    callSid,
    callerNumber: input.caller ?? "+447700900001",
    callReason: "New enquiry",
    outcome: input.outcome ?? "enquiry",
    needsYouHeadline: "Call the pupil back",
    needsYouSummary: "A pupil asked about lessons.",
    summaryHeadline: "Lesson enquiry",
    summaryBody: "A pupil asked about lessons.",
    turns: [{ speaker: "caller", text: "I want automatic lessons." }],
    dualcontrolSynced: false,
    startedAt: input.startedAt ?? START,
    durationSeconds: 60,
  });
}

test("London hours: 8am to 8pm, in winter and summer", () => {
  assert.equal(londonHour(new Date("2026-01-06T07:59:00Z")), 7);
  assert.equal(withinNudgeHours(new Date("2026-01-06T07:59:00Z")), false);
  assert.equal(withinNudgeHours(new Date("2026-01-06T08:00:00Z")), true);
  assert.equal(withinNudgeHours(new Date("2026-01-06T19:59:00Z")), true);
  assert.equal(withinNudgeHours(new Date("2026-01-06T20:00:00Z")), false);
  // In July London is one hour ahead of UTC.
  assert.equal(withinNudgeHours(new Date("2026-07-06T06:59:00Z")), false);
  assert.equal(withinNudgeHours(new Date("2026-07-06T07:00:00Z")), true);
  assert.equal(withinNudgeHours(new Date("2026-07-06T18:59:00Z")), true);
  assert.equal(withinNudgeHours(new Date("2026-07-06T19:00:00Z")), false);
});

test("an enquiry still New after two hours gets one nudge with the caller and the words still needs a callback", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const callId = await saveCall(pool, school, "call-1");
    const { fetchImpl, sent } = pushRecorder();

    const early = await sendDueNudges(pool, new Date("2026-01-06T10:59:00Z"), fetchImpl);
    assert.equal(early.sent, 0, "not before two hours");
    assert.equal(sent.length, 0);

    const due = await sendDueNudges(pool, new Date("2026-01-06T11:00:00Z"), fetchImpl);
    assert.equal(due.sent, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /\+447700900001 still needs a callback/);
    assert.equal(sent[0].data.callId, callId, "tapping opens that call");
    assert.equal(sent[0].data.kind, "nudge");
  });
});

test("each call is nudged at most once, even when the job runs again", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    await saveCall(pool, school, "call-1");
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    await sendDueNudges(pool, new Date("2026-01-06T13:00:00Z"), fetchImpl);
    // A call saved again at the end of the call keeps its claim.
    await saveCall(pool, school, "call-1");
    await sendDueNudges(pool, new Date("2026-01-06T14:00:00Z"), fetchImpl);
    assert.equal(sent.length, 1);
  });
});

test("a call labelled Contacted, Booked or Not interested before the delay is not nudged", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    for (const [index, label] of ["contacted", "booked", "not_interested"].entries()) {
      const id = await saveCall(pool, school, `call-${index}`);
      await pool.query("update call_transcripts set lead_label = $2 where id = $1", [id, label]);
    }
    const { fetchImpl, sent } = pushRecorder();
    const result = await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 0);
  });
});

test("messages, transferred calls and calls with no outcome are never nudged", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    await saveCall(pool, school, "msg", { outcome: "out_of_hours_message" });
    await saveCall(pool, school, "moved", { outcome: "transferred" });
    await saveCall(pool, school, "other", { outcome: "other" });
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    assert.equal(sent.length, 0);
  });
});

test("a nudge that falls due outside 8am to 8pm waits until 8am", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    await saveCall(pool, school, "late", { startedAt: new Date("2026-01-06T19:00:00Z") });
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, new Date("2026-01-06T21:30:00Z"), fetchImpl);
    await sendDueNudges(pool, new Date("2026-01-07T03:00:00Z"), fetchImpl);
    await sendDueNudges(pool, new Date("2026-01-07T07:59:00Z"), fetchImpl);
    assert.equal(sent.length, 0, "nothing overnight");
    await sendDueNudges(pool, new Date("2026-01-07T08:00:00Z"), fetchImpl);
    assert.equal(sent.length, 1, "sent at 8am");
  });
});

test("nudges are off by default, and a school with push off gets nothing", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const off = await seedSchool(pool, "off@alpha.test", false);
    const noPush = await seedSchool(pool, "nopush@alpha.test", true);
    await pool.query("update clients set push_notifications_enabled = false where id = $1", [noPush]);
    await saveCall(pool, off, "a");
    await saveCall(pool, noPush, "b");
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    assert.equal(sent.length, 0);

    const defaults = await pool.query<{ callback_nudges_enabled_at: Date | null }>(
      "select callback_nudges_enabled_at from clients where id = $1",
      [off],
    );
    assert.equal(defaults.rows[0].callback_nudges_enabled_at, null);
  });
});

test("calls from before a school switched nudges on, and calls over a day old, are not nudged", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    await pool.query("update clients set callback_nudges_enabled_at = $2 where id = $1", [school, new Date("2026-01-06T09:30:00Z")]);
    await saveCall(pool, school, "before", { startedAt: START });
    await saveCall(pool, school, "ancient", { startedAt: new Date("2026-01-04T09:00:00Z") });
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    assert.equal(sent.length, 0);
  });
});

test("a school sees nudges only for its own calls", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool, "sam@alpha.test");
    const beta = await seedSchool(pool, "pat@beta.test");
    await saveCall(pool, alpha, "alpha-call", { caller: "+447700900111" });
    await saveCall(pool, beta, "beta-call", { caller: "+447700900222" });
    const { fetchImpl, sent } = pushRecorder();
    await sendDueNudges(pool, THREE_HOURS_LATER, fetchImpl);
    assert.equal(sent.length, 2);
    const byToken = new Map(sent.map((item) => [item.to, item.body]));
    assert.match(byToken.get("ExponentPushToken[sam@alpha.test]") ?? "", /111/);
    assert.doesNotMatch(byToken.get("ExponentPushToken[sam@alpha.test]") ?? "", /222/);
    assert.match(byToken.get("ExponentPushToken[pat@beta.test]") ?? "", /222/);
  });
});

test("a push failure is contained and never throws out of the job", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    await saveCall(pool, school, "call-1");
    const failing = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const result = await sendDueNudges(pool, THREE_HOURS_LATER, failing);
    assert.equal(result.sent, 0);
    // The call itself is untouched.
    const row = await pool.query("select outcome, lead_label from call_transcripts");
    assert.equal(row.rows[0].outcome, "enquiry");
    assert.equal(row.rows[0].lead_label, "new");
  });
});

test("the Settings switch turns nudges on and off, and the profile reports it", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    await seedSchool(pool, "sam@alpha.test", false);
    const runtime: ReceptionistRuntime = {
      enabled: true,
      pool,
      encryptionKey: testEncryptionKey(),
      now: () => THREE_HOURS_LATER,
      liveAnnounceDelayMs: 0,
    };
    const app = createApp({ receptionist: runtime });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    try {
      const client = await pool.query<{ id: string }>("select id from clients where contact_email = 'sam@alpha.test'");
      const issued = await issueCompanionLink(pool, client.rows[0].id, THREE_HOURS_LATER);
      const verified = await fetch(`${base}/api/amber/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: issued.token }),
      });
      const token = ((await verified.json()) as { token: string }).token;
      const send = (body: unknown) =>
        fetch(`${base}/api/amber/settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });

      const initial = (await (await fetch(`${base}/api/amber/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
        notifications: { callback_nudges_enabled: boolean };
      };
      assert.equal(initial.notifications.callback_nudges_enabled, false);

      const bad = await send({ callback_nudges_enabled: "yes" });
      assert.equal(bad.status, 400);

      const on = (await (await send({ callback_nudges_enabled: true })).json()) as { notifications: { callback_nudges_enabled: boolean } };
      assert.equal(on.notifications.callback_nudges_enabled, true);
      const stamp = await pool.query<{ callback_nudges_enabled_at: Date }>("select callback_nudges_enabled_at from clients");
      // Switching it on again does not move the start time.
      await send({ callback_nudges_enabled: true });
      const again = await pool.query<{ callback_nudges_enabled_at: Date }>("select callback_nudges_enabled_at from clients");
      assert.equal(again.rows[0].callback_nudges_enabled_at.getTime(), stamp.rows[0].callback_nudges_enabled_at.getTime());

      const off = (await (await send({ callback_nudges_enabled: false })).json()) as { notifications: { callback_nudges_enabled: boolean } };
      assert.equal(off.notifications.callback_nudges_enabled, false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
