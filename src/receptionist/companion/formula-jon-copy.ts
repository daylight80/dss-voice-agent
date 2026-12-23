/**
 * Copies a finished Formula Jon call into that school's app account. The voice line
 * itself is unchanged, and nothing here runs until the call and its email are done.
 * No usage alerts, charges, pushes or cut-offs: minutes are only counted.
 */

import type pg from "pg";
import type { CallSummaryRecord, CapturedTool } from "../../call-summary.js";
import { sentToDualControl } from "../../formula-jon-call.js";
import { billableMinutes } from "../calls/billing.js";
import { insertCallRow, insertLead, finishCall } from "../clients/repo.js";
import { withTransaction } from "../db/pool.js";
import { planByKey } from "../plans.js";
import { callReasonFor, needsYouCopy, turnsFromLines, upsertCallTranscript, type CompanionOutcome } from "./transcripts.js";

export const FORMULA_JON_APP_CLIENT_ID = "8b5f88fd-d88b-4ab4-8459-8ccdfeeb98dc";

const MESSAGE_TYPES = new Set(["reschedule", "cancellation", "complaint", "urgent_lesson_day", "other"]);

function text(value: unknown, max = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().slice(0, max) || undefined;
}

export async function copyFormulaJonCall(
  pool: pg.Pool,
  input: { record: CallSummaryRecord; tools: CapturedTool[]; assistantName: string },
  clientId: string = FORMULA_JON_APP_CLIENT_ID,
): Promise<void> {
  const { record, tools } = input;
  const dualControl = sentToDualControl(record.callId);
  const found = await pool.query<{ plan: "entry" | "plan200" | "plan300"; retention_days: number }>(
    "select plan::text, retention_days from clients where id = $1 and status <> 'closed'",
    [clientId],
  );
  const client = found.rows[0];
  if (!client) return;

  const startedAt = new Date(record.startedAt);
  const endedAt = new Date(record.endedAt);
  const purgeAfter = new Date(startedAt.getTime() + client.retention_days * 24 * 60 * 60 * 1000);
  const enquiries = tools.filter((tool) => tool.name === "save_enquiry" && tool.result.ok === true);
  const transferred = tools.some((tool) => tool.name === "transfer_to_jon" && tool.result.transferred === true);
  const lesson = enquiries.some((tool) => !MESSAGE_TYPES.has(text(tool.args.type) ?? ""));
  const outcome: CompanionOutcome = transferred
    ? "transferred"
    : lesson
      ? "enquiry"
      : enquiries.length
        ? "out_of_hours_message"
        : "other";
  const callerName = record.callerName;
  const needs = needsYouCopy({ outcome, callerName, summary: record.summary });
  const lines = record.transcript.split("\n");

  await withTransaction(pool, async (client_) => {
    // The repo helpers only run queries, so the transaction's connection serves as the pool.
    const db = client_ as unknown as pg.Pool;
    const already = await db.query("select 1 from calls where xai_call_id = $1", [record.callId]);
    if (already.rowCount) return;
    const callRowId = await insertCallRow(db, {
      clientId,
      xaiCallId: record.callId,
      fromE164: record.callerNumber,
      toE164: undefined,
      isTest: false,
      startedAt,
      purgeAfter,
    });
    let callbackNumber = record.callerNumber;
    for (const enquiry of enquiries) {
      const phone = text(enquiry.result.phone, 30) ?? record.callerNumber;
      callbackNumber = phone ?? callbackNumber;
      await insertLead(db, {
        clientId,
        callRowId,
        type: MESSAGE_TYPES.has(text(enquiry.args.type) ?? "") ? "message" : "lead",
        isTest: false,
        name: text(enquiry.args.name, 200),
        phone,
        details: {
          area: text(enquiry.args.postcode_or_area),
          preferred_time: text(enquiry.args.preferred_times),
          message: text(enquiry.args.message, 2000),
          consent_to_contact: true,
        },
        purgeAfter,
      });
    }
    if (dualControl) await db.query("update leads set dualcontrol_status = 'sent' where call_id = $1 and type = 'lead'", [callRowId]);

    const minutes = billableMinutes(record.durationSeconds, false);
    await finishCall(db, {
      xaiCallId: record.callId,
      endedAt,
      durationSeconds: record.durationSeconds,
      billableMinutes: minutes,
      outcome: record.outcome,
      summary: record.summary,
      transcript: { lines, tools: record.tools },
    });
    await upsertCallTranscript(db, {
      clientId,
      callSid: record.callId,
      callerNumber: record.callerNumber,
      callbackNumber,
      callReason: callReasonFor(outcome, []),
      outcome,
      needsYouHeadline: needs.headline,
      needsYouSummary: needs.summary,
      summaryHeadline: needs.headline,
      summaryBody: record.summary,
      turns: turnsFromLines(lines, input.assistantName),
      dualcontrolSynced: dualControl,
      startedAt,
      durationSeconds: record.durationSeconds,
    });

    // Calendar months: there is no billing date for this account.
    const monthStart = new Date(Date.UTC(endedAt.getUTCFullYear(), endedAt.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(endedAt.getUTCFullYear(), endedAt.getUTCMonth() + 1, 1));
    await db.query(
      `insert into usage_periods (client_id, period_start, period_end, allowance_minutes)
       values ($1, $2, $3, $4) on conflict (client_id, period_start) do nothing`,
      [clientId, monthStart, monthEnd, planByKey(client.plan)?.allowanceMinutes ?? 0],
    );
    await db.query("update usage_periods set used_minutes = used_minutes + $3 where client_id = $1 and period_start = $2", [
      clientId,
      monthStart,
      minutes,
    ]);
  });
}
