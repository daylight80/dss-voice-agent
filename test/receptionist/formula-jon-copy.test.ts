import assert from "node:assert/strict";
import test from "node:test";
import type { CallSummaryRecord, CapturedTool } from "../../src/call-summary.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { copyFormulaJonCall } from "../../src/receptionist/companion/formula-jon-copy.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

const record: CallSummaryRecord = {
  type: "call_summary",
  callId: "fj-1",
  callerNumber: "+447700900002",
  callerName: "Sam",
  startedAt: "2026-12-23T10:00:00.000Z",
  endedAt: "2026-12-23T10:02:30.000Z",
  durationSeconds: 150,
  outcome: "enquiry",
  summary: "Sam wants automatic lessons.",
  summarySource: "fallback",
  tools: [],
  transcript: "Amber: Hello\nCaller: I want lessons",
  subject: "Formula Jon call",
};
const tools: CapturedTool[] = [
  {
    name: "save_enquiry",
    args: { name: "Sam", postcode_or_area: "SM5", type: "lesson" },
    result: { ok: true, phone: "+447700900003" },
    at: record.startedAt,
  },
];

test("a finished Formula Jon call appears once in the app account", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "plan200", contactEmail: "jon@school.test" });
    await copyFormulaJonCall(pool, { record, tools, assistantName: "Amber" }, id);
    await copyFormulaJonCall(pool, { record, tools, assistantName: "Amber" }, id);

    const transcript = await pool.query(
      "select outcome, callback_number, jsonb_array_length(transcript_turns) as turns from call_transcripts where client_id = $1",
      [id],
    );
    assert.deepEqual(transcript.rows, [{ outcome: "enquiry", callback_number: "+447700900003", turns: 2 }]);
    const leads = await pool.query("select type, name, phone from leads where client_id = $1", [id]);
    assert.deepEqual(leads.rows, [{ type: "lead", name: "Sam", phone: "+447700900003" }]);
    const usage = await pool.query("select allowance_minutes, used_minutes, overage_pence from usage_periods where client_id = $1", [id]);
    assert.deepEqual(usage.rows, [{ allowance_minutes: 200, used_minutes: 3, overage_pence: 0 }]);
  });
});

test("a transcript labelled Amber Light is copied as the receptionist", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "plan200", contactEmail: "jon@school.test" });
    const named = { ...record, transcript: "Amber Light: Hello\nCaller: I want lessons" };
    await copyFormulaJonCall(pool, { record: named, tools, assistantName: "Amber Light" }, id);
    const rows = await pool.query("select transcript_turns from call_transcripts where client_id = $1", [id]);
    const turns = JSON.stringify(rows.rows[0].transcript_turns);
    assert.match(turns, /Hello/);
    assert.doesNotMatch(turns, /Amber Light:/);
  });
});

test("nothing is copied for a missing or closed account", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "plan200", contactEmail: "jon@school.test" });
    await pool.query("update clients set status = 'closed' where id = $1", [id]);
    await copyFormulaJonCall(pool, { record, tools, assistantName: "Amber" }, id);
    await copyFormulaJonCall(pool, { record, tools, assistantName: "Amber" });
    assert.equal((await pool.query("select 1 from calls")).rowCount, 0);
  });
});
