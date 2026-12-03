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
import { dialable, renderCallEmail } from "./layout.js";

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

type LeadRow = {
  id: string;
  type: keyof typeof WANTS;
  name: string | null;
  phone: string | null;
  email: string | null;
  details: Record<string, string | boolean | undefined>;
  created_at: Date;
};

/** The call itself, the first box of every email. */
const callRows = (call: {
  from?: string | null;
  startedAt?: Date | null;
  seconds?: number | null;
  outcome?: string | null;
}): Array<[string, unknown]> => [
  ["Number they rang from", call.from],
  ["Call time", call.startedAt ? when(call.startedAt) : ""],
  ["Length", typeof call.seconds === "number" ? formatDuration(call.seconds) : ""],
  ["Outcome", call.outcome],
];

/**
 * Send one email for everything saved on this enquiry's call, if a try is due.
 * Claimed first, so two senders never send it twice.
 */
export async function emailLead(deps: HandOffDeps, leadId: string, notSaved?: string): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const claim = await deps.pool.query<LeadRow>(
    `update leads set email_attempts = email_attempts + 1,
            email_due_at = $2::timestamptz + make_interval(mins => power(5, email_attempts)::int)
      where (id = $1 or call_id = (select call_id from leads where id = $1))
        and emailed_at is null and not is_test and email_attempts < $3
        and (email_due_at is null or email_due_at <= $2)
      returning id, type, name, phone, email, details, created_at`,
    [leadId, now, MAX_EMAIL_ATTEMPTS],
  );
  if (!claim.rows.length) return false;
  const leads = claim.rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());

  const row = (await deps.pool.query(
    `select l.client_id, k.from_e164, k.started_at, k.duration_seconds, k.outcome, k.summary, k.transcript,
            c.school_name, c.assistant_name, c.contact_email, c.notify_emails, c.copy_dss,
            c.dualcontrol_form_key_enc is not null as has_key
       from leads l join clients c on c.id = l.client_id left join calls k on k.id = l.call_id
      where l.id = $1`,
    [leads[0].id],
  )).rows[0];

  const name = leads.map((lead) => lead.name).find(Boolean);
  const phone = leads.map((lead) => lead.phone).find(Boolean);
  const transcript: string[] = row.transcript ?? [];
  const email = renderCallEmail({
    school: row.school_name,
    heading: "New enquiry",
    number: dialable(phone ?? undefined) ?? row.from_e164 ?? undefined,
    boxes: [
      {
        title: "Call details",
        rows: [
          ["Name", name],
          ["Phone", phone],
          ...callRows({ from: row.from_e164, startedAt: row.started_at, seconds: row.duration_seconds, outcome: row.outcome }),
        ],
      },
      { title: "Call summary", text: row.summary ?? undefined },
      ...leads.map((lead) => {
        const consented = lead.details.consent_to_contact === true;
        return {
          title: "Enquiry details",
          rows: [
            ["Wants", WANTS[lead.type]],
            ["Name", lead.name],
            ["Phone", lead.phone],
            ["Email", lead.email],
            ["Area", lead.details.area],
            ["Lesson type", lead.details.lesson_type],
            ["Preferred time", lead.details.preferred_time],
            ["Message", lead.details.message],
            ["Notes", lead.details.notes],
            ["Happy to be contacted", consented ? "Yes" : "No, they did not agree"],
          ] as Array<[string, unknown]>,
          text: !consented && row.has_key && lead.type !== "message"
            ? "This was not sent to DualControl because they did not agree to be contacted."
            : undefined,
        };
      }),
      { title: "Not saved", text: notSaved },
      { title: "Transcript", text: transcript.join("\n") },
    ],
    signOff: signOff(row),
  });

  const sent = await deps.sendEmail({
    clientId: row.client_id,
    to: recipients(row),
    // Callers' details are the school's: the agency is copied only if this client says so.
    copyGrant: row.copy_dss,
    subject: `New enquiry for ${row.school_name}: ${name ?? "caller"}`,
    ...email,
  });
  if (sent) {
    await deps.pool.query("update leads set emailed_at = $2 where id = any($1::uuid[])", [leads.map((l) => l.id), now]);
  }
  return sent;
}

/**
 * Enquiries and callbacks only: messages stay in email.
 * Tried once: a second post could make a second enquiry.
 */
export async function postToDualControl(deps: HandOffDeps, leadId: string): Promise<void> {
  if (!deps.dualControlBase) return;
  const row = (await deps.pool.query(
    `select l.name, l.phone, l.email, l.details, k.from_e164, c.dualcontrol_form_key_enc as key
       from leads l join clients c on c.id = l.client_id left join calls k on k.id = l.call_id
      where l.id = $1 and not l.is_test and l.type <> 'message'`,
    [leadId],
  )).rows[0];
  if (!row?.key) return;
  let result: string = "failed";
  try {
    result = await sendClientEnquiry(
      {
        name: row.name ?? undefined,
        // No number given: the one they rang from, unless it was withheld.
        phone: row.phone || (row.from_e164 ?? undefined),
        email: row.email ?? undefined,
        details: row.details,
      },
      { key: decryptSecret(row.key, deps.encryptionKey), base: deps.dualControlBase, fetchImpl: deps.fetchImpl },
    );
  } catch (err) {
    console.error(`[lead ${leadId}] DualControl post failed`, (err as Error).name);
  }
  await deps.pool.query("update leads set dualcontrol_status = $2 where id = $1", [leadId, result]);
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

/**
 * When a call ends: write its summary and send the school one email. With an
 * enquiry, that email is the enquiry's and is retried; without one it is tried once.
 */
export async function emailFinishedCall(
  deps: HandOffDeps & { summarise?: typeof summariseTranscript },
  call: FinishedCall,
): Promise<void> {
  const transcript = call.lines.join("\n");
  const taken = call.tools.filter((tool) => tool.name !== "transfer_call");
  let summary: string | undefined;
  if (deps.summarise) {
    ({ summary } = await deps.summarise(
      { transcript, details: formatToolDetails(taken), outcome: call.outcome },
      { reader: "a UK driving school, about a call its AI receptionist answered" },
    ));
    const prices = factsSchema.parse(call.facts).prices.map((price) => price.amountPence);
    if (mentionsUnconfirmedPrice(summary, prices)) {
      summary = "No summary is shown because it mentioned a price you have not confirmed. The transcript is below.";
    }
    await deps.pool.query("update calls set summary = $2 where id = $1 and client_id = $3",
      [call.callRowId, summary, call.clientId]);
  }

  // Details the caller gave that could not be saved are only here.
  const failed = taken.filter((tool) => tool.result.ok !== true);
  const notSaved = failed.length ? formatToolDetails(failed) : undefined;

  const waiting = (await deps.pool.query<{ id: string }>(
    `update leads set email_due_at = null
      where call_id = $1 and client_id = $2 and emailed_at is null and not is_test and email_attempts = 0
      returning id`,
    [call.callRowId, call.clientId],
  )).rows;
  if (waiting.length) {
    await emailLead(deps, waiting[0].id, notSaved);
    return;
  }
  if (!deps.summarise) return;

  const row = (await deps.pool.query(
    "select school_name, assistant_name, contact_email, notify_emails, copy_dss from clients where id = $1",
    [call.clientId],
  )).rows[0];
  await deps.sendEmail({
    clientId: call.clientId,
    to: recipients(row),
    copyGrant: row.copy_dss,
    subject: `Call summary for ${row.school_name}: ${call.callerName ?? call.callerNumber ?? "unknown caller"}`,
    ...renderCallEmail({
      school: row.school_name,
      heading: "Call summary",
      number: call.callerNumber,
      boxes: [
        {
          title: "Call details",
          rows: [
            ["Name", call.callerName],
            ...callRows({
              from: call.callerNumber ?? "Not given",
              startedAt: call.startedAt,
              seconds: durationSeconds(call.startedAt, call.endedAt),
              outcome: call.outcome,
            }),
          ],
        },
        { title: "Call summary", text: summary },
        { title: "Not saved", text: notSaved },
        { title: "Transcript", text: transcript || "(nothing was said)" },
      ],
      signOff: signOff(row),
    }),
  });
}
