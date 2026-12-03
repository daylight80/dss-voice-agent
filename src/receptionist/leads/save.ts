/**
 * Hand a saved enquiry and a finished call to the school. The database row is
 * written first, so a failed email loses nothing.
 */

import {
  formatToolDetails,
  summariseTranscript,
  type CapturedTool,
} from "../../call-summary.js";
import { durationSeconds, formatDuration, formatLondonDateTime } from "../../london-time.js";
import { factsSchema } from "../clients/facts.js";
import type { SendEmail } from "../calls/usage.js";
import { decryptSecret } from "../db/crypto.js";
import type { Pool } from "../db/pool.js";
import { mentionsUnconfirmedPrice } from "../script/guard.js";
import { sendClientEnquiry } from "./dualcontrol.js";

export type HandOffDeps = {
  pool: Pool;
  sendEmail: SendEmail;
  encryptionKey: Buffer;
  /** Absent: nothing is posted to DualControl. */
  dualControlBase?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

/** The first try and three more, 1, 5 and 25 minutes apart. */
const MAX_EMAIL_ATTEMPTS = 4;

const WANTS = { lead: "Driving lessons", callback: "A call back", message: "To leave a message" };

const recipients = (row: { notify_emails: string[]; contact_email: string }) =>
  row.notify_emails.length ? row.notify_emails.join(", ") : row.contact_email;

const when = (at: Date) => {
  const { date, time } = formatLondonDateTime(at);
  return `${date}, ${time} (UK time)`;
};

const signOff = (row: { assistant_name: string; school_name: string }) =>
  `${row.assistant_name}, the AI receptionist for ${row.school_name}`;

/** Send one enquiry's email if a try is due. Claimed first, so two senders never send it twice. */
export async function emailLead(deps: HandOffDeps, leadId: string): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const claim = await deps.pool.query(
    `update leads set email_attempts = email_attempts + 1,
            email_due_at = $2::timestamptz + make_interval(mins => power(5, email_attempts)::int)
      where id = $1 and emailed_at is null and not is_test and email_attempts < $3
        and (email_due_at is null or email_due_at <= $2)`,
    [leadId, now, MAX_EMAIL_ATTEMPTS],
  );
  if (!claim.rowCount) return false;

  const row = (await deps.pool.query(
    `select l.client_id, l.type, l.name, l.phone, l.email, l.details, k.from_e164, k.started_at,
            c.school_name, c.assistant_name, c.contact_email, c.notify_emails, c.copy_dss,
            c.dualcontrol_form_key_enc is not null as has_key
       from leads l join clients c on c.id = l.client_id left join calls k on k.id = l.call_id
      where l.id = $1`,
    [leadId],
  )).rows[0];
  const consented = row.details.consent_to_contact === true;
  const line = (label: string, value: unknown) => (typeof value === "string" && value ? `${label}: ${value}` : "");
  const sent = await deps.sendEmail({
    clientId: row.client_id,
    to: recipients(row),
    // Callers' details are the school's: the agency is copied only if this client says so.
    copyGrant: row.copy_dss,
    subject: `New enquiry for ${row.school_name}: ${row.name ?? "caller"}`,
    text: [
      [
        `Wants: ${WANTS[row.type as keyof typeof WANTS]}`,
        line("Name", row.name),
        line("Phone", row.phone),
        line("Email", row.email),
        line("Number they rang from", row.from_e164),
        line("Area", row.details.area),
        line("Lesson type", row.details.lesson_type),
        line("Preferred time", row.details.preferred_time),
        line("Message", row.details.message),
        line("Notes", row.details.notes),
        row.started_at ? `Call time: ${when(row.started_at)}` : "",
        `Happy to be contacted: ${consented ? "Yes" : "No, they did not agree"}`,
      ].filter(Boolean).join("\n"),
      !consented && row.has_key ? "This was not sent to DualControl because they did not agree to be contacted." : "",
      signOff(row),
    ].filter(Boolean).join("\n\n"),
  });
  if (sent) await deps.pool.query("update leads set emailed_at = $2 where id = $1", [leadId, now]);
  return sent;
}

/** Tried once: a second post could make a second enquiry. */
export async function postToDualControl(deps: HandOffDeps, leadId: string): Promise<void> {
  if (!deps.dualControlBase) return;
  const row = (await deps.pool.query(
    `select l.name, l.phone, l.email, l.details, c.dualcontrol_form_key_enc as key
       from leads l join clients c on c.id = l.client_id where l.id = $1 and not l.is_test`,
    [leadId],
  )).rows[0];
  if (!row?.key) return;
  let result: string = "failed";
  try {
    result = await sendClientEnquiry(
      { name: row.name ?? undefined, phone: row.phone ?? undefined, email: row.email ?? undefined, details: row.details },
      { key: decryptSecret(row.key, deps.encryptionKey), base: deps.dualControlBase, fetchImpl: deps.fetchImpl },
    );
  } catch (err) {
    console.error(`[lead ${leadId}] DualControl post failed`, (err as Error).name);
  }
  await deps.pool.query("update leads set dualcontrol_status = $2 where id = $1", [leadId, result]);
}

/** Straight after saving. Neither half can stop the other. */
export async function handOff(deps: HandOffDeps, leadId: string): Promise<void> {
  const log = (what: string) => (err: unknown) =>
    console.error(`[lead ${leadId}] ${what}`, (err as Error).name);
  await Promise.all([
    emailLead(deps, leadId).catch(log("could not be emailed; it will be tried again")),
    postToDualControl(deps, leadId).catch(log("could not record the DualControl result")),
  ]);
}

/** The retries, and anything a restart interrupted. */
export async function emailDueLeads(deps: HandOffDeps): Promise<void> {
  const due = await deps.pool.query<{ id: string }>(
    `select id from leads where emailed_at is null and not is_test and email_attempts < $1
        and (email_due_at is null or email_due_at <= $2) order by created_at`,
    [MAX_EMAIL_ATTEMPTS, deps.now?.() ?? new Date()],
  );
  for (const { id } of due.rows) {
    await emailLead(deps, id).catch((err: unknown) =>
      console.error(`[lead ${id}] could not be emailed`, (err as Error).name),
    );
  }
}

export type FinishedCall = {
  clientId: string;
  callRowId: string;
  callerNumber?: string;
  callerName?: string;
  startedAt: Date;
  endedAt: Date;
  outcome: string;
  lines: string[];
  tools: CapturedTool[];
  /** The script's facts, for the prices the school has confirmed. */
  facts: unknown;
};

/** Store a short summary of the call and email it to the school. shortcut: one try; the transcript is kept either way. */
export async function emailCallSummary(
  deps: HandOffDeps & { summarise: typeof summariseTranscript },
  call: FinishedCall,
): Promise<void> {
  const transcript = call.lines.join("\n");
  const details = formatToolDetails(call.tools.filter((tool) => tool.name !== "transfer_call"));
  let { summary } = await deps.summarise(
    { transcript, details, outcome: call.outcome },
    { reader: "a UK driving school, about a call its AI receptionist answered" },
  );
  const prices = factsSchema.parse(call.facts).prices.map((price) => price.amountPence);
  if (mentionsUnconfirmedPrice(summary, prices)) {
    summary = "No summary is shown because it mentioned a price you have not confirmed. The transcript is below.";
  }
  await deps.pool.query("update calls set summary = $2 where id = $1 and client_id = $3",
    [call.callRowId, summary, call.clientId]);

  const row = (await deps.pool.query(
    "select school_name, assistant_name, contact_email, notify_emails, copy_dss from clients where id = $1",
    [call.clientId],
  )).rows[0];
  await deps.sendEmail({
    clientId: call.clientId,
    to: recipients(row),
    copyGrant: row.copy_dss,
    subject: `Call summary for ${row.school_name}: ${call.callerName ?? call.callerNumber ?? "unknown caller"}`,
    text: [
      [
        `Caller: ${call.callerNumber ?? "Number not given"}`,
        call.callerName ? `Name: ${call.callerName}` : "",
        `Call time: ${when(call.startedAt)}`,
        `Length: ${formatDuration(durationSeconds(call.startedAt, call.endedAt))}`,
        `Outcome: ${call.outcome}`,
      ].filter(Boolean).join("\n"),
      `Summary:\n${summary}`,
      `Details taken:\n${details}`,
      `Transcript:\n${transcript || "(nothing was said)"}`,
      signOff(row),
    ].join("\n\n"),
  });
}
