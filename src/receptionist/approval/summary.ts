/** Everything Grant needs to see before approving a client. */

import type { Pool } from "../db/pool.js";
import { PLANS, type PlanKey } from "../plans.js";
import { describeChecks, type Check } from "./test-call.js";

export type Summary = {
  schoolName: string;
  contactName: string;
  contactEmail: string;
  assistantName: string;
  plan: PlanKey;
  notifyEmails: string[];
  number: string;
  dryRun: boolean;
  version: number;
  greeting: string;
  instructions: string;
  facts: unknown;
  checks: Check[];
  transcript: string[];
};

export async function loadSummary(pool: Pool, clientId: string): Promise<Summary | undefined> {
  const result = await pool.query(
    `select c.school_name, c.contact_name, c.contact_email, c.assistant_name, c.plan, c.notify_emails,
            n.e164, n.twilio_number_sid, v.version, v.greeting, v.instructions, v.facts_snapshot,
            s.detail, k.transcript
       from clients c
       join lateral (select * from client_numbers where client_id = c.id and released_at is null
                      order by created_at desc limit 1) n on true
       join lateral (select * from script_versions where client_id = c.id order by version desc limit 1) v on true
       left join provisioning_steps s on s.client_id = c.id and s.step = 'test_call'
       left join calls k on k.id::text = s.external_id
      where c.id = $1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    schoolName: row.school_name,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    assistantName: row.assistant_name,
    plan: row.plan,
    notifyEmails: row.notify_emails,
    number: row.e164,
    dryRun: row.twilio_number_sid.startsWith("dry-"),
    version: row.version,
    greeting: row.greeting,
    instructions: row.instructions,
    facts: row.facts_snapshot,
    checks: row.detail?.checks ?? [],
    transcript: row.transcript ?? [],
  };
}

export function approvalEmail(summary: Summary, link: string): { subject: string; text: string } {
  const plan = PLANS[summary.plan];
  return {
    subject: `Amber: approve ${summary.schoolName}`,
    text: [
      summary.dryRun ? "DRY RUN: no number was bought and no test call was made." : "",
      `School: ${summary.schoolName}\nContact: ${summary.contactName}, ${summary.contactEmail}\nPlan: ${plan.name}, ${plan.minutes} minutes\nNumber: ${summary.number}`,
      `Approve, ask for changes or reject (nothing happens until you press a button):\n${link}\nThe link lasts 7 days.`,
      `Greeting:\n${summary.greeting}`,
      summary.checks.length ? `Test call checks:\n${describeChecks(summary.checks)}` : "",
      summary.transcript.length ? `Test call transcript:\n${summary.transcript.join("\n")}` : "",
      `Facts:\n${JSON.stringify(summary.facts, null, 2)}`,
      `Full script (version ${summary.version}):\n${summary.instructions}`,
    ].filter(Boolean).join("\n\n"),
  };
}
