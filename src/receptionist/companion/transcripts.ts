import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import type { CapturedTool } from "../../call-summary.js";

export const TRANSCRIPT_RETENTION_DAYS = 30;

export type TranscriptTurn = {
  speaker: "receptionist" | "caller";
  text: string;
  ts?: string;
};

/** The fixed set of lead labels a school can give a call. New is the default. */
export const LEAD_LABELS = ["new", "contacted", "booked", "not_interested"] as const;
export type LeadLabel = (typeof LEAD_LABELS)[number];

export type CompanionOutcome = "enquiry" | "out_of_hours_message" | "transferred" | "other";

export function transcriptExpiry(startedAt: Date): Date {
  return new Date(startedAt.getTime() + TRANSCRIPT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

export function turnsFromLines(lines: string[], speakerLabel: string): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const line of lines) {
    const split = line.indexOf(": ");
    if (split < 0) continue;
    const label = line.slice(0, split);
    const text = line.slice(split + 2).trim();
    if (!text) continue;
    const speaker = label === "Caller" ? "caller" : "receptionist";
    void speakerLabel;
    turns.push({ speaker, text });
  }
  return turns;
}

export function companionOutcome(tools: CapturedTool[]): CompanionOutcome {
  if (tools.some((tool) => tool.name === "transfer_call" && tool.result.transferred === true)) return "transferred";
  if (tools.some((tool) => (tool.name === "save_lead" || tool.name === "book_callback") && tool.result.ok === true)) {
    return "enquiry";
  }
  if (tools.some((tool) => tool.name === "leave_message" && tool.result.ok === true)) return "out_of_hours_message";
  return "other";
}

export function callReasonFor(outcome: CompanionOutcome, tools: CapturedTool[]): string {
  if (outcome === "transferred") return "General";
  if (tools.some((tool) => tool.name === "book_callback" && tool.result.ok === true)) return "Appointments";
  if (outcome === "enquiry") return "New enquiry";
  if (outcome === "out_of_hours_message") return "Out-of-hours message";
  return "General";
}

export function needsYouCopy(input: {
  outcome: CompanionOutcome;
  callerName?: string;
  summary: string;
}): { headline: string; summary: string } {
  const who = input.callerName?.trim() || "A caller";
  if (input.outcome === "enquiry") {
    return {
      headline: `${who} needs a call back about lessons`,
      summary: clipSentences(input.summary, 3) || `${who} left a pupil enquiry. Please call them back.`,
    };
  }
  if (input.outcome === "out_of_hours_message") {
    return {
      headline: `${who} left an out-of-hours message`,
      summary: clipSentences(input.summary, 3) || `${who} asked the school to get in touch.`,
    };
  }
  if (input.outcome === "transferred") {
    return {
      headline: `${who} was transferred to the school`,
      summary: clipSentences(input.summary, 3) || "The call was put through during opening hours.",
    };
  }
  return {
    headline: "A new call was received",
    summary: clipSentences(input.summary, 3) || "Open AI Call Assist to read the call summary.",
  };
}

/** Held by erasure and by the end-of-call write, so one cannot slip past the other. */
export async function lockCallerData(db: pg.PoolClient, clientId: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtext($1))", [`caller-data:${clientId}`]);
}

/** False, and nothing written, when the call's record has been erased since it began. */
export async function upsertCallTranscriptUnlessErased(
  pool: pg.Pool,
  input: Parameters<typeof upsertCallTranscript>[1],
): Promise<boolean> {
  return withTransaction(pool, async (db) => {
    await lockCallerData(db, input.clientId);
    const call = await db.query("select 1 from calls where client_id = $1 and xai_call_id = $2", [input.clientId, input.callSid]);
    if (!call.rowCount) return false;
    await upsertCallTranscript(db, input);
    return true;
  });
}

export async function upsertCallTranscript(
  pool: pg.Pool | pg.PoolClient,
  input: {
    clientId: string;
    callSid: string;
    callerNumber?: string;
    callbackNumber?: string;
    callReason: string;
    outcome: CompanionOutcome;
    needsYouHeadline: string;
    needsYouSummary: string;
    summaryHeadline: string;
    summaryBody: string;
    turns: TranscriptTurn[];
    dualcontrolSynced: boolean;
    startedAt: Date;
    durationSeconds?: number;
    takenOverAt?: Date | null;
  },
): Promise<string> {
  const expiresAt = transcriptExpiry(input.startedAt);
  const result = await pool.query<{ id: string }>(
    `insert into call_transcripts (
       client_id, call_sid, caller_number, callback_number, call_reason, outcome,
       needs_you_headline, needs_you_summary, summary_headline, summary_body,
       transcript_turns, dualcontrol_synced, started_at, duration_seconds, expires_at, taken_over_at
     ) values (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11::jsonb, $12, $13, $14, $15, $16
     )
     on conflict (client_id, call_sid) do update set
       caller_number = excluded.caller_number,
       callback_number = excluded.callback_number,
       call_reason = excluded.call_reason,
       outcome = excluded.outcome,
       needs_you_headline = excluded.needs_you_headline,
       needs_you_summary = excluded.needs_you_summary,
       summary_headline = excluded.summary_headline,
       summary_body = excluded.summary_body,
       transcript_turns = excluded.transcript_turns,
       dualcontrol_synced = excluded.dualcontrol_synced,
       duration_seconds = excluded.duration_seconds,
       expires_at = excluded.expires_at,
       taken_over_at = coalesce(excluded.taken_over_at, call_transcripts.taken_over_at)
     returning id`,
    [
      input.clientId,
      input.callSid,
      input.callerNumber ?? null,
      input.callbackNumber ?? null,
      input.callReason,
      input.outcome,
      input.needsYouHeadline,
      input.needsYouSummary,
      input.summaryHeadline,
      input.summaryBody,
      JSON.stringify(input.turns),
      input.dualcontrolSynced,
      input.startedAt,
      input.durationSeconds ?? null,
      expiresAt,
      input.takenOverAt ?? null,
    ],
  );
  return result.rows[0].id;
}

/** Delete companion transcripts past the 30-day text retention window. */
export async function purgeExpiredCallTranscripts(pool: pg.Pool, now: Date): Promise<number> {
  const result = await pool.query<{ purge_expired_call_transcripts: number }>(
    "select purge_expired_call_transcripts($1::timestamptz) as purge_expired_call_transcripts",
    [now],
  );
  return result.rows[0]?.purge_expired_call_transcripts ?? 0;
}

function clipSentences(text: string, max: number): string {
  const parts = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
  return parts.slice(0, max).join(" ");
}
