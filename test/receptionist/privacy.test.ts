import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type pg from "pg";
import { deleteSchool } from "../../src/receptionist/admin/delete-school.js";
import { eraseCaller, purgeExpired } from "../../src/receptionist/admin/retention.js";
import { automatedChecks } from "../../src/receptionist/approval/flow.js";
import { insertCallRow, insertClient, insertLead } from "../../src/receptionist/clients/repo.js";
import { transitionClient } from "../../src/receptionist/clients/state.js";
import { FORMULA_JON_APP_CLIENT_ID } from "../../src/receptionist/companion/formula-jon-copy.js";
import { upsertCallTranscript, upsertCallTranscriptUnlessErased } from "../../src/receptionist/companion/transcripts.js";
import { defaultMigrationsDir, migrate } from "../../src/receptionist/db/migrate.js";
import { limitedCallLine } from "../../src/receptionist/script/limited.js";
import { renderGreeting } from "../../src/receptionist/script/render.js";
import { checkOnboardingTrial, findTrialBlock, recordTrial, trialIdentity } from "../../src/receptionist/stripe/trial.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const NOTICE = "Calls are transcribed so we can follow up on your enquiry.";
const OLD = "Just so you know, calls are transcribed and monitored for quality and training.";
const CALLER = "+447700900001";
const OTHER = "+447700900002";

test("greetings carry the new transcription notice", () => {
  const now = new Date("2026-12-30T10:00:00Z");
  const greeting = renderGreeting({ schoolName: "Alpha", assistantName: "Amber", now });
  assert.equal(greeting.line, `Good morning. Thank you for calling Alpha. I'm Amber, the AI receptionist. ${NOTICE} How may I assist you today?`);
  const returning = renderGreeting({ schoolName: "Alpha", assistantName: "Amber", now, callerName: "Sam Lee" });
  assert.match(returning.hint, /so we can follow up on your enquiry\. Hi Sam, nice to hear from you again\. How may I assist you today\?/);
  assert.equal(
    limitedCallLine("Alpha", "Amber"),
    `I'm Amber, the AI receptionist for Alpha. I can't take a full enquiry right now. ${NOTICE} Please tell me your name, your number and a short message, and I will pass it to the school.`,
  );
});

test("the approval check needs the new notice", () => {
  const check = (greeting: string) =>
    automatedChecks({ greeting, school: "Alpha", assistant: "Amber", callerText: "hello", connectedSeconds: 1 }).find(
      (item) => item.name === "transcription notice",
    )!.ok;
  assert.equal(check(`I'm Amber. ${NOTICE}`), true);
  assert.equal(check("calls are transcribed, so we can follow up on your enquiry"), true);
  assert.equal(check(OLD), false);
  assert.equal(check("I'm Amber, the AI receptionist."), false);
});

async function school(pool: pg.Pool, name: string, id?: string): Promise<string> {
  const created = await insertClient(pool, { plan: "entry", contactEmail: `${name.toLowerCase()}@alpha.test`, schoolName: name });
  if (!id) return created;
  await pool.query("update clients set id = $2 where id = $1", [created, id]);
  return id;
}

const closedAt = async (pool: pg.Pool, id: string): Promise<Date | null> =>
  (await pool.query("select closed_at from clients where id = $1", [id])).rows[0].closed_at;

const count = async (pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> =>
  (await pool.query(sql, params)).rowCount ?? 0;

test("closing records the date once, and reopening clears it", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha");
    assert.equal(await closedAt(pool, id), null);
    await transitionClient(pool, { clientId: id, to: "closed", actor: "system" }).catch(() =>
      pool.query("update clients set status = 'closed' where id = $1", [id]),
    );
    const first = await closedAt(pool, id);
    assert.ok(first);
    await pool.query("update clients set status = 'closed' where id = $1", [id]);
    assert.deepEqual(await closedAt(pool, id), first);
    assert.deepEqual(await deleteSchool(pool, { clientId: id, confirm: "Alpha", actor: "grant" }), { ok: true });
    assert.deepEqual(await closedAt(pool, id), first);
    await pool.query("update clients set status = 'active' where id = $1", [id]);
    assert.equal(await closedAt(pool, id), null);
    const rejected = await school(pool, "Rejected");
    await pool.query("update clients set status = 'rejected' where id = $1", [rejected]);
    assert.ok(await closedAt(pool, rejected));
  });
});

async function closedSince(pool: pg.Pool, name: string, since: string, id?: string): Promise<string> {
  const created = await school(pool, name, id);
  await pool.query("update clients set status = 'closed' where id = $1", [created]);
  await pool.query("update clients set closed_at = $2 where id = $1", [created, since]);
  await pool.query("insert into audit_log (actor, action, client_id) values ('system', 'note', $1)", [created]);
  await pool.query("insert into trial_history (email, client_id) values ($1, $2)", [`${name.toLowerCase()}@alpha.test`, created]);
  return created;
}

const held = async (pool: pg.Pool, id: string): Promise<[number, number]> => [
  await count(pool, "select 1 from audit_log where client_id = $1", [id]),
  await count(pool, "select 1 from trial_history where client_id = $1", [id]),
];

test("audit and trial records go two calendar years after closure, not before", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const now = new Date("2028-02-28T12:00:00Z");
    const leap = await pool.query("select retention_expired('2024-02-29T12:00:00Z', '2026-02-28T12:00:00Z') as due");
    assert.equal(leap.rows[0].due, true);
    const due = await closedSince(pool, "Due", "2026-02-28T12:00:00Z");
    const early = await closedSince(pool, "Early", "2026-02-28T12:00:01Z");
    const protectedOne = await closedSince(pool, "Jon", "2020-01-01T00:00:00Z", FORMULA_JON_APP_CLIENT_ID);
    const reserved = await closedSince(pool, "Dss", "2020-01-01T00:00:00Z");
    await pool.query("insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, status) values ($1, '+442081941993', 'PN-test', 'BU-test', 'released')", [reserved]);
    const active = await school(pool, "Live");
    await pool.query("insert into audit_log (actor, action, client_id) values ('system', 'note', $1)", [active]);
    await pool.query("insert into audit_log (actor, action) values ('system', 'global')");
    await pool.query("insert into usage_periods (client_id, period_start, period_end, allowance_minutes) values ($1, now(), now(), 1)", [due]);
    const orphan = "11111111-1111-1111-1111-111111111111";
    await pool.query("insert into audit_log (actor, action, client_id) values ('system', 'orphan', $1)", [orphan]);
    await pool.query("insert into trial_history (email) values ('nobody@alpha.test')");

    const counts = await purgeExpired(pool, now);
    assert.deepEqual([counts.auditRecords, counts.trialRecords], [1, 1]);
    assert.deepEqual(await held(pool, due), [0, 0]);
    assert.deepEqual(await held(pool, early), [1, 1]);
    assert.deepEqual(await held(pool, protectedOne), [1, 1]);
    assert.deepEqual(await held(pool, reserved), [1, 1]);
    assert.deepEqual((await held(pool, active))[0], 1);
    assert.equal(await count(pool, "select 1 from audit_log where action = 'global'"), 1);
    assert.equal(await count(pool, "select 1 from usage_periods where client_id = $1", [due]), 1);
    assert.equal(await count(pool, "select 1 from clients where id = $1", [due]), 1);
    assert.equal(await count(pool, "select 1 from audit_log where action = 'orphan'"), 1);

    // Orphans run from the first time they are seen, and the date does not move.
    await purgeExpired(pool, new Date("2029-02-28T12:00:00Z"));
    assert.equal(await count(pool, "select 1 from audit_log where action = 'orphan'"), 1);
    await purgeExpired(pool, new Date("2030-02-28T12:00:00Z"));
    assert.equal(await count(pool, "select 1 from audit_log where action = 'orphan'"), 0);
    assert.equal(await count(pool, "select 1 from trial_history where email = 'nobody@alpha.test'"), 0);
    // A later entry for a school already past two years goes on the next run.
    await pool.query("insert into audit_log (actor, action, client_id) values ('system', 'late', $1)", [due]);
    await purgeExpired(pool, new Date("2030-03-01T00:00:00Z"));
    assert.deepEqual((await held(pool, due))[0], 0);
  });
});

test("an expired trial record no longer blocks a new trial", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const old = await school(pool, "Old");
    const identity = trialIdentity({ email: "old@alpha.test", name: "Old", postcode: "SM1 4LS", website: "old.example.com" });
    await recordTrial(pool, identity, old);
    await pool.query("update trial_history set contact_mobile = '07700900009' where client_id = $1", [old]);
    await pool.query("update clients set status = 'closed' where id = $1", [old]);
    await pool.query("update clients set closed_at = '2025-01-01T00:00:00Z' where id = $1", [old]);
    assert.equal(await findTrialBlock(pool, identity, new Date("2026-12-31T23:59:59Z")), "email");
    const later = new Date("2027-01-01T00:00:00Z");
    assert.equal(await findTrialBlock(pool, identity, later), undefined);
    const next = await school(pool, "Next");
    await pool.query("insert into trial_history (email, client_id) values ('next@alpha.test', $1)", [next]);
    const reason = await checkOnboardingTrial(
      pool,
      next,
      { website: "old.example.com", mobile: "07700 900009", name: "Old", postcode: "SM1 4LS" },
      later,
    );
    assert.equal(reason, undefined);
    const again = await school(pool, "Again");
    await recordTrial(pool, trialIdentity({ email: "old@alpha.test" }), again, later);
    assert.equal(await count(pool, "select 1 from trial_history where client_id = $1", [old]), 0);
  });
});

test("the migration backfills closure dates and rewrites stored greetings", { skip: databaseSkip }, async () => {
  const before = await fs.mkdtemp(path.join(os.tmpdir(), "before-025-"));
  for (const name of await fs.readdir(defaultMigrationsDir())) {
    if (name < "025") await fs.copyFile(path.join(defaultMigrationsDir(), name), path.join(before, name));
  }
  await withSchema(async (pool) => {
    const audited = await school(pool, "Audited");
    const deleted = await school(pool, "Deleted");
    const unknown = await school(pool, "Unknown");
    const jon = await school(pool, "Jon", FORMULA_JON_APP_CLIENT_ID);
    await pool.query("update clients set status = 'closed' where id = any($1)", [[audited, deleted, unknown]]);
    await pool.query(
      `insert into audit_log (at, actor, action, client_id, meta) values
       ('2025-03-01Z', 'system', 'status_transition', $1, '{"to":"closed"}'),
       ('2024-01-01Z', 'system', 'invalid_status_transition', $1, '{"to":"closed"}'),
       ('2025-04-01Z', 'grant', 'school_deleted', $2, '{}')`,
      [audited, deleted],
    );
    for (const id of [audited, jon]) {
      await pool.query(
        `insert into script_versions (client_id, version, greeting, instructions, facts_snapshot, approved_at)
         values ($1, 1, $2, 'keep', '{}'::jsonb, '2025-01-01Z')`,
        [id, `Hello. ${OLD} How may I assist you today?`],
      );
    }
    assert.deepEqual(await migrate(pool), ["025_privacy_retention.sql", "026_calendar_connections.sql", "027_calendar_connection_fixes.sql"]);
    assert.equal((await closedAt(pool, audited))?.toISOString(), "2025-03-01T00:00:00.000Z");
    assert.equal((await closedAt(pool, deleted))?.toISOString(), "2025-04-01T00:00:00.000Z");
    assert.ok(await closedAt(pool, unknown));
    const fallback = await pool.query("select id from clients where closed_at_fallback");
    assert.deepEqual(fallback.rows, [{ id: unknown }]);
    const scripts = await pool.query("select client_id, greeting, approved_at is not null as approved from script_versions");
    const by = new Map(scripts.rows.map((row) => [row.client_id, row]));
    assert.equal(by.get(audited).greeting, `Hello. ${NOTICE} How may I assist you today?`);
    assert.equal(by.get(audited).approved, true);
    assert.match(by.get(jon).greeting, /monitored for quality and training/);
    assert.equal(await count(pool, "select 1 from audit_log"), 3);
  }, before);
});

async function call(pool: pg.Pool, clientId: string, sid: string, caller: string, from: string | undefined = caller): Promise<void> {
  const later = new Date(Date.now() + 86_400_000);
  if (from !== "no-row") {
    await insertCallRow(pool, { clientId, xaiCallId: sid, fromE164: from || undefined, isTest: false, startedAt: new Date(), purgeAfter: later });
  }
  await upsertCallTranscript(pool, transcript(clientId, sid, caller));
  await pool.query("insert into live_calls (call_sid, client_id, caller_number, started_at) values ($1, $2, $3, now())", [sid, clientId, caller]);
}

function transcript(clientId: string, sid: string, caller: string) {
  return {
    clientId,
    callSid: sid,
    callerNumber: caller || undefined,
    callReason: "General",
    outcome: "other" as const,
    needsYouHeadline: "h",
    needsYouSummary: "s",
    summaryHeadline: "h",
    summaryBody: "s",
    turns: [],
    dualcontrolSynced: false,
    startedAt: new Date(),
  };
}

test("erasing a caller removes their transcripts and live text, and nobody else's", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha");
    const other = await school(pool, "Beta");
    await call(pool, id, "linked", CALLER);
    await call(pool, id, "no-number-on-transcript", "", CALLER);
    await call(pool, id, "no-number-on-call", CALLER, "");
    await call(pool, id, "orphaned", CALLER, "no-row");
    await call(pool, id, "someone-else", OTHER);
    await call(pool, other, "other-school", CALLER);
    await pool.query("insert into caller_memory (client_id, caller_e164, name, last_call_at) values ($1, $2, 'Sam', now())", [id, CALLER]);
    await insertLead(pool, { clientId: id, type: "lead", isTest: false, phone: CALLER, details: {}, purgeAfter: new Date() });

    assert.deepEqual(await eraseCaller(pool, id, "  ", "grant"), { calls: 0, leads: 0, memory: 0, transcripts: 0 });

    // A forced failure rolls everything back.
    await pool.query("alter table audit_log add constraint no_erasure check (action <> 'erasure')");
    await assert.rejects(eraseCaller(pool, id, CALLER, "grant"));
    assert.equal(await count(pool, "select 1 from call_transcripts"), 6);
    assert.equal(await count(pool, "select 1 from caller_memory"), 1);
    await pool.query("alter table audit_log drop constraint no_erasure");

    assert.deepEqual(await eraseCaller(pool, id, CALLER, "grant"), { calls: 3, leads: 1, memory: 1, transcripts: 4 });
    const left = async (table: string) => (await pool.query(`select call_sid from ${table} order by 1`)).rows.map((row) => row.call_sid);
    assert.deepEqual(await left("call_transcripts"), ["other-school", "someone-else"]);
    assert.deepEqual(await left("live_calls"), ["other-school", "someone-else"]);

    // The end of an erased call must not write it back.
    assert.equal(await upsertCallTranscriptUnlessErased(pool, transcript(id, "linked", CALLER)), false);
    assert.equal(await upsertCallTranscriptUnlessErased(pool, transcript(id, "someone-else", OTHER)), true);
    assert.equal(await count(pool, "select 1 from call_transcripts where call_sid = 'linked'"), 0);
  });
});
