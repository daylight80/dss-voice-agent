import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { purgeExpired } from "../../src/receptionist/admin/retention.js";
import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { upsertCallTranscript } from "../../src/receptionist/companion/transcripts.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const OPEN = new Date("2026-01-06T10:00:00.000Z");
const STARTED = new Date("2026-01-06T09:00:00.000Z");

type ListedCall = { id: string; lead_label: string; outcome: string; summary_body: string };

async function saveCall(pool: pg.Pool, clientId: string, callSid: string, summary = "A pupil asked about lessons."): Promise<string> {
  return upsertCallTranscript(pool, {
    clientId,
    callSid,
    callerNumber: "+447700900001",
    callReason: "New enquiry",
    outcome: "enquiry",
    needsYouHeadline: "Call the pupil back",
    needsYouSummary: "A pupil asked about lessons.",
    summaryHeadline: "Lesson enquiry",
    summaryBody: summary,
    turns: [{ speaker: "caller", text: "I want automatic lessons." }],
    dualcontrolSynced: false,
    startedAt: STARTED,
    durationSeconds: 60,
  });
}

test("every call starts as new, and a label shows in the list and detail and can be filtered on", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const first = await saveCall(pool, school, "call-1");
    const second = await saveCall(pool, school, "call-2");
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const before = (await (await get(base, "/api/amber/calls", token)).json()) as { calls: ListedCall[] };
      assert.deepEqual(before.calls.map((call) => call.lead_label), ["new", "new"]);

      const set = await patch(base, `/api/amber/calls/${first}/label`, { label: "contacted" }, token);
      assert.equal(set.status, 200);
      assert.deepEqual(await set.json(), { id: first, lead_label: "contacted" });

      const detail = (await (await get(base, `/api/amber/calls/${first}`, token)).json()) as { lead_label: string };
      assert.equal(detail.lead_label, "contacted");

      const filtered = (await (await get(base, "/api/amber/calls?label=contacted", token)).json()) as { calls: ListedCall[] };
      assert.deepEqual(filtered.calls.map((call) => call.id), [first]);
      const stillNew = (await (await get(base, "/api/amber/calls?label=new", token)).json()) as { calls: ListedCall[] };
      assert.deepEqual(stillNew.calls.map((call) => call.id), [second]);

      const withOutcome = (await (await get(base, "/api/amber/calls?label=contacted&outcome=transferred", token)).json()) as {
        calls: ListedCall[];
      };
      assert.equal(withOutcome.calls.length, 0);

      const bad = await get(base, "/api/amber/calls?label=hot", token);
      assert.equal(bad.status, 400);
    } finally {
      await close();
    }
  });
});

test("a saved label shows on a second sign-in and survives the call being saved again", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const id = await saveCall(pool, school, "call-1");
    const { base, close } = await listen(pool);
    try {
      const phone = await signIn(pool, base, "sam@alpha.test");
      await patch(base, `/api/amber/calls/${id}/label`, { label: "booked" }, phone);
      const tablet = await signIn(pool, base, "sam@alpha.test");
      assert.notEqual(tablet, phone);
      const seen = (await (await get(base, `/api/amber/calls/${id}`, tablet)).json()) as { lead_label: string };
      assert.equal(seen.lead_label, "booked");

      // The call session saves the transcript again when it ends. The label must stay.
      assert.equal(await saveCall(pool, school, "call-1"), id);
      const after = (await (await get(base, `/api/amber/calls/${id}`, tablet)).json()) as { lead_label: string };
      assert.equal(after.lead_label, "booked");
    } finally {
      await close();
    }
  });
});

test("another school cannot read or change a label, and an unsigned request is refused", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const alpha = await seedSchool(pool);
    await seedSchool(pool, { email: "bea@beta.test", school: "Beta Motors School" });
    const id = await saveCall(pool, alpha, "call-alpha");
    const { base, close } = await listen(pool);
    try {
      const beta = await signIn(pool, base, "bea@beta.test");
      const refused = await patch(base, `/api/amber/calls/${id}/label`, { label: "booked" }, beta);
      assert.equal(refused.status, 404);
      const betaList = (await (await get(base, "/api/amber/calls?label=booked", beta)).json()) as { calls: ListedCall[] };
      assert.equal(betaList.calls.length, 0);
      const stored = await pool.query<{ lead_label: string }>("select lead_label from call_transcripts where id = $1", [id]);
      assert.equal(stored.rows[0].lead_label, "new");

      const unsigned = await fetch(`${base}/api/amber/calls/${id}/label`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "booked" }),
      });
      assert.equal(unsigned.status, 401);
    } finally {
      await close();
    }
  });
});

test("a value outside the list is refused and the label does not change", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const id = await saveCall(pool, school, "call-1");
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      await patch(base, `/api/amber/calls/${id}/label`, { label: "contacted" }, token);
      for (const label of ["hot", "", "Contacted", 3, null]) {
        const res = await patch(base, `/api/amber/calls/${id}/label`, { label }, token);
        assert.equal(res.status, 400, `label ${String(label)}`);
        assert.match(((await res.json()) as { error: string }).error, /new, contacted, booked or not_interested/);
      }
      const missing = await patch(base, `/api/amber/calls/${id}/label`, {}, token);
      assert.equal(missing.status, 400);
      const stored = await pool.query<{ lead_label: string }>("select lead_label from call_transcripts where id = $1", [id]);
      assert.equal(stored.rows[0].lead_label, "contacted");
    } finally {
      await close();
    }
  });
});

test("changing a label leaves the summary, transcript, outcome and expiry alone, and the label goes with the call at 30 days", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const id = await saveCall(pool, school, "call-1", "A pupil asked about automatic lessons.");
    const snapshot = async () =>
      (
        await pool.query(
          `select outcome, summary_headline, summary_body, needs_you_headline, needs_you_summary,
                  transcript_turns, expires_at, started_at, duration_seconds, dualcontrol_synced
           from call_transcripts where id = $1`,
          [id],
        )
      ).rows[0];
    const before = await snapshot();
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const res = await patch(base, `/api/amber/calls/${id}/label`, { label: "not_interested" }, token);
      assert.equal(res.status, 200);
      assert.deepEqual(await snapshot(), before);
    } finally {
      await close();
    }

    const later = new Date(STARTED.getTime() + 31 * 24 * 60 * 60 * 1000);
    await purgeExpired(pool, later);
    const gone = await pool.query("select 1 from call_transcripts where id = $1", [id]);
    assert.equal(gone.rows.length, 0);
  });
});

async function seedSchool(pool: pg.Pool, input?: { email?: string; school?: string }): Promise<string> {
  const facts = sampleFacts({
    contact_email: input?.email ?? "sam@alpha.test",
    school_name: input?.school ?? "Alpha Driving School",
    notify_emails: [input?.email ?? "sam@alpha.test"],
  });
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
  return id;
}

async function signIn(pool: pg.Pool, base: string, email: string): Promise<string> {
  const client = await pool.query<{ id: string }>("select id from clients where contact_email = $1", [email]);
  const issued = await issueCompanionLink(pool, client.rows[0].id, OPEN);
  const verified = await post(base, "/api/amber/auth/verify", { token: issued.token });
  assert.equal(verified.status, 200);
  return ((await verified.json()) as { token: string }).token;
}

async function listen(
  pool: pg.Pool,
  extra?: Partial<ReceptionistRuntime>,
): Promise<{ base: string; close: () => Promise<void> }> {
  const runtime: ReceptionistRuntime = {
    enabled: true,
    pool,
    encryptionKey: testEncryptionKey(),
    now: extra?.now ?? (() => OPEN),
    fetchImpl: extra?.fetchImpl,
    liveAnnounceDelayMs: 0,
  };
  const app = createApp({ receptionist: runtime });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function post(base: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function patch(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function get(base: string, path: string, token: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
}
