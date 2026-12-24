import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";

import { issueCompanionLink } from "../../src/receptionist/companion/auth.js";
import { resetCompanionLimitsForTests } from "../../src/receptionist/companion/routes.js";
import { upsertCallTranscript } from "../../src/receptionist/companion/transcripts.js";
import type { ReceptionistRuntime } from "../../src/receptionist/runtime.js";
import { sampleFacts } from "../helpers/facts.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";
import { leadDetails } from "../../src/receptionist/calls/session.js";
import { qualificationFields, qualificationFromDetails, qualificationLines } from "../../src/receptionist/calls/qualification.js";
import { renderCallNotificationEmail } from "../../src/receptionist/companion/email.js";
import { CLIENT_TOOLS } from "../../src/receptionist/calls/tools.js";

const OPEN = new Date("2026-01-06T10:00:00.000Z");
const STARTED = new Date("2026-01-06T09:00:00.000Z");

async function saveCall(pool: pg.Pool, clientId: string, callSid: string): Promise<string> {
  return upsertCallTranscript(pool, {
    clientId,
    callSid,
    callerNumber: "+447700900001",
    callReason: "New enquiry",
    outcome: "enquiry",
    needsYouHeadline: "Call the pupil back",
    needsYouSummary: "A pupil asked about lessons.",
    summaryHeadline: "Lesson enquiry",
    summaryBody: "A pupil asked about lessons.",
    turns: [{ speaker: "caller", text: "I want automatic lessons." }],
    dualcontrolSynced: false,
    startedAt: STARTED,
    durationSeconds: 60,
  });
}

type Listed = { id: string; call_sid: string; outcome: string; qualification: Record<string, string | null> | null };

test("qualification keeps valid fields, tidies the postcode and silently drops junk", () => {
  const fields = qualificationFields({
    transmission: "Automatic",
    postcode: "  sm14dp ",
    provisional_licence: "maybe",
    experience: "some_lessons",
    test_date: "2027-03-14",
    preferred_days: "weekday evenings",
    secret: "do not store",
  });
  assert.deepEqual(fields, {
    transmission: "automatic",
    postcode: "SM1 4DP",
    experience: "some_lessons",
    test_date: "2027-03-14",
    preferred_days: "weekday evenings",
  });
  assert.deepEqual(qualificationFields({ transmission: "hover", postcode: "not a postcode", experience: 4 }), {});
  assert.equal(qualificationFields({ postcode: "sm1" }).postcode, "SM1");
  assert.equal(qualificationFromDetails({ consent_to_contact: true, area: "Sutton" }), null);
  assert.equal(qualificationFromDetails(null), null);
});

test("the saved lead details carry only validated qualification keys alongside the existing ones", () => {
  const details = leadDetails({
    name: "Jo",
    area: "Sutton",
    consent_to_contact: true,
    transmission: "manual",
    provisional_licence: "yes",
    postcode: "xx",
    unknown_key: "x",
  });
  assert.deepEqual(details, { area: "Sutton", transmission: "manual", provisional_licence: "yes", consent_to_contact: true });
  assert.deepEqual(leadDetails({ consent_to_contact: false }), { consent_to_contact: false });
});

test("qualification lines leave out blank fields and read cleanly", () => {
  assert.deepEqual(qualificationLines({ transmission: "manual", experience: "nearly_ready", postcode: "CR0" }), [
    ["Gearbox", "Manual"],
    ["Postcode", "CR0"],
    ["Experience", "Nearly test ready"],
  ]);
  assert.deepEqual(qualificationLines({}), []);
});

test("the tools offer the new optional fields without making any of them required", () => {
  for (const name of ["save_lead", "book_callback"]) {
    const tool = CLIENT_TOOLS.find((item) => item.name === name)!;
    const props = tool.parameters.properties as Record<string, unknown>;
    for (const key of ["transmission", "postcode", "provisional_licence", "experience", "test_date", "preferred_days"]) {
      assert.ok(key in props, `${name} has ${key}`);
      assert.ok(!(tool.parameters.required as string[]).includes(key));
    }
  }
});

test("the call email shows captured fields and omits the block when there are none", () => {
  const base = {
    receptionistName: "Amber",
    schoolName: "Alpha Driving School",
    needsYouHeadline: "Call back",
    needsYouSummary: "A pupil rang.",
    phoneNumber: "07700900001",
    callReason: "New enquiry",
    startedAt: new Date("2026-01-06T09:00:00Z"),
    summaryHeadline: "Enquiry",
    summaryBody: "Wants lessons.",
    openInAmberUrl: "https://example.test/a",
    viewCallUrl: "https://example.test/b",
  };
  const without = renderCallNotificationEmail(base);
  assert.ok(!without.text.includes("ABOUT THE PUPIL"));
  assert.ok(!without.html.includes("ABOUT THE PUPIL"));
  const withQ = renderCallNotificationEmail({ ...base, qualification: [["Gearbox", "Manual"], ["Preferred days", "<b>Saturdays</b>"]] });
  assert.ok(withQ.text.includes("Gearbox: Manual"));
  assert.ok(withQ.html.includes("&lt;b&gt;Saturdays&lt;/b&gt;"));
  assert.ok(!withQ.html.includes("<b>Saturdays</b>"));
});

test("the calls API adds qualification and returns null for old rows", { skip: databaseSkip }, async () => {
  resetCompanionLimitsForTests();
  await withSchema(async (pool) => {
    const school = await seedSchool(pool);
    const withLead = await saveCall(pool, school, "call-q");
    const plain = await saveCall(pool, school, "call-old");
    const call = await pool.query<{ id: string }>(
      `insert into calls (client_id, xai_call_id, started_at, purge_after) values ($1, 'call-q', $2, $3) returning id`,
      [school, STARTED, new Date("2027-01-01T00:00:00Z")],
    );
    await pool.query(
      `insert into leads (client_id, call_id, type, name, details, purge_after)
       values ($1, $2, 'lead', 'Jo', $3::jsonb, $4)`,
      [
        school,
        call.rows[0].id,
        JSON.stringify({ consent_to_contact: true, urgency: "urgent_today", short_notice_test: true, out_of_area: true, call_category: "existing_pupil_urgent", transmission: "automatic", postcode: "SM1 4DP", preferred_days: "<script>x</script>" }),
        new Date("2027-01-01T00:00:00Z"),
      ],
    );
    const { base, close } = await listen(pool);
    try {
      const token = await signIn(pool, base, "sam@alpha.test");
      const list = (await (await get(base, "/api/amber/calls", token)).json()) as { calls: Listed[] };
      const found = list.calls.find((item) => item.id === withLead)!;
      assert.deepEqual(found.qualification, {
        transmission: "automatic",
        postcode: "SM1 4DP",
        provisional_licence: null,
        experience: null,
        test_date: null,
        preferred_days: "<script>x</script>",
      });
      assert.equal(list.calls.find((item) => item.id === plain)!.qualification, null);
      const detail = (await (await get(base, `/api/amber/calls/${withLead}`, token)).json()) as Listed & { lead_label: string };
      assert.equal(detail.qualification?.postcode, "SM1 4DP");
      assert.equal(detail.lead_label, "new");
      const old = (await (await get(base, `/api/amber/calls/${plain}`, token)).json()) as Listed;
      assert.equal(old.qualification, null);
      const flags = (item: unknown) => item as { urgency: string; call_category: string | null };
      assert.equal(flags(detail).urgency, "urgent_today");
      assert.equal(flags(detail).call_category, "existing_pupil_urgent");
      assert.equal(flags(old).urgency, "normal");
      assert.equal(flags(old).call_category, null);
      assert.equal((detail as unknown as { short_notice_test: boolean }).short_notice_test, true);
      assert.equal((old as unknown as { short_notice_test: boolean }).short_notice_test, false);

      const patch = (body: unknown) =>
        fetch(`${base}/api/amber/settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
      assert.equal((await patch({ short_notice_test_weeks: 13 })).status, 400);
      assert.equal((await patch({ short_notice_test_policy: "decline" })).status, 200);
      const me = (await (await get(base, "/api/amber/me", token)).json()) as {
        school: { short_notice_test_weeks: number; short_notice_test_policy: string };
      };
      assert.equal(me.school.short_notice_test_weeks, 6);
      assert.equal(me.school.short_notice_test_policy, "decline");

      const ids = async (query: string) =>
        ((await (await get(base, `/api/amber/calls${query}`, token)).json()) as { calls: Listed[] }).calls.map((c) => c.id);
      assert.deepEqual(await ids("?out_of_area=true"), [withLead]);
      assert.deepEqual(await ids("?out_of_area=false"), [plain]);
      assert.equal((await ids("")).length, 2);
      assert.equal((await patch({ covered_postcodes: ["nowhere"] })).status, 400);
      assert.equal((await patch({ covered_postcodes: ["sm1 4dp", "rh2"], out_of_area_policy: "polite_decline" })).status, 200);
      const after = (await (await get(base, "/api/amber/me", token)).json()) as {
        school: { covered_postcodes: string[]; out_of_area_policy: string; short_notice_test_policy: string };
      };
      assert.deepEqual(after.school.covered_postcodes, ["SM1", "RH2"]);
      assert.equal(after.school.out_of_area_policy, "polite_decline");
      assert.equal(after.school.short_notice_test_policy, "decline");

      type Dual = { dualcontrol: { linked: boolean; editable: boolean } };
      const stored = async () =>
        (await pool.query<{ enc: string | null }>("select dualcontrol_form_key_enc as enc from clients where id = $1", [school])).rows[0].enc;
      assert.equal((await patch({ dualcontrol_form_key: "no" })).status, 400);
      const linked = await patch({ dualcontrol_form_key: "https://example.test/enquire/abcd1234efgh" });
      assert.equal(linked.status, 200);
      const body = await linked.text();
      assert.ok(!body.includes("abcd1234efgh"));
      assert.equal((JSON.parse(body) as Dual).dualcontrol.linked, true);
      const cipher = await stored();
      assert.ok(cipher && !cipher.includes("abcd1234efgh"));
      assert.equal((await patch({ push_notifications_enabled: true })).status, 200);
      assert.equal(await stored(), cipher);
      const removed = (await (await patch({ dualcontrol_form_key: "" })).json()) as Dual;
      assert.equal(removed.dualcontrol.linked, false);
      assert.equal(await stored(), null);
    } finally {
      await close();
    }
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
