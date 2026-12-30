import crypto from "node:crypto";
import type pg from "pg";
import { formatClientDetails, loadClientContactDetails } from "../clients/contact-details.js";
import { applyTransition } from "../clients/state.js";
import { receptionistConfig } from "../config.js";
import { withTransaction } from "../db/pool.js";
import { RECORDING, renderGreeting } from "../script/render.js";
import type { ClientFacts } from "../clients/facts.js";
import { isOnTrial } from "../calls/usage.js";
import { cancelRejectedTrial, startTrialAtGoLive } from "../stripe/golive.js";
import type { StripeGateway } from "../stripe/gateway.js";
import { hashToken, newToken } from "../tokens.js";
import { escapeHtml } from "../web/html.js";

export type Check = { name: string; ok: boolean; required: boolean };

export function automatedChecks(input: {
  greeting: string;
  school: string;
  assistant: string;
  callerText: string;
  connectedSeconds: number;
}): Check[] {
  return [
    { name: "receptionist name", ok: input.greeting.includes(input.assistant), required: true },
    { name: "school name", ok: input.school.length > 0 && input.greeting.includes(input.school), required: true },
    { name: "AI receptionist", ok: input.greeting.includes("AI receptionist"), required: true },
    { name: "transcription notice", ok: spokenWords(input.greeting).includes(spokenWords(RECORDING)), required: true },
    { name: "connected in time", ok: input.connectedSeconds <= 20, required: true },
    { name: "caller was heard", ok: input.callerText.trim().length > 0, required: true },
  ];
}

/** Speech-to-text may punctuate or capitalise the notice differently. */
function spokenWords(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function checksPass(checks: Check[]): boolean {
  return checks.every((check) => !check.required || check.ok);
}

export async function runDryRunTestCall(
  pool: pg.Pool,
  clientId: string,
  now: Date,
): Promise<{ ok: boolean; checks: Check[]; greeting: string }> {
  const client = await pool.query<{ school_name: string; assistant_name: string; facts: ClientFacts; e164: string | null }>(
    `select c.school_name, c.assistant_name, c.facts, n.e164
     from clients c
     left join client_numbers n on n.client_id = c.id and n.status = 'active'
     where c.id = $1`,
    [clientId],
  );
  const row = client.rows[0];
  if (!row) throw new Error("Client not found");
  const greeting = renderGreeting({
    schoolName: row.school_name || "the school",
    assistantName: row.assistant_name || "Amber",
    now,
  }).line;
  const caller = "Test Pupil. Can someone call me back about lessons?";
  const checks = automatedChecks({
    greeting,
    school: row.school_name || "",
    assistant: row.assistant_name || "Amber",
    callerText: caller,
    connectedSeconds: 2,
  });
  const purge = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  await pool.query(
    `insert into calls (client_id, xai_call_id, from_e164, to_e164, is_test, started_at, ended_at, duration_seconds, billable_minutes, outcome, transcript, purge_after)
     values ($1, $2, $3, $4, true, $5, $5, 12, 0, 'test', $6::jsonb, $7)`,
    [
      clientId,
      `dry-test-${clientId}`,
      "+447700900000",
      row.e164,
      now,
      JSON.stringify({
        lines: [
          { role: "assistant", text: greeting },
          { role: "caller", text: caller },
        ],
      }),
      purge,
    ],
  );
  await pool.query(
    `insert into provisioning_steps (client_id, step, status, error, updated_at)
     values ($1, 'test_call', $2, $3, now())
     on conflict (client_id, step) do update set status = excluded.status, error = excluded.error, updated_at = now()`,
    [clientId, checksPass(checks) ? "done" : "failed", checksPass(checks) ? null : "A required check failed"],
  );
  return { ok: checksPass(checks), checks, greeting };
}

export async function requestApproval(
  pool: pg.Pool,
  clientId: string,
  now: Date,
  send?: (message: { to: string; subject: string; text: string }) => Promise<void>,
  testCallId?: string,
): Promise<{ token: string }> {
  const version = await pool.query<{ version: number; greeting: string; instructions: string }>(
    `select version, greeting, instructions from script_versions where client_id = $1 order by version desc limit 1`,
    [clientId],
  );
  const script = version.rows[0];
  if (!script) throw new Error("No script");
  const { token, hash } = newToken();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  await withTransaction(pool, async (db) => {
    await db.query(
      `insert into approvals (client_id, script_version, test_call_id, requested_at) values ($1, $2, $3, $4)`,
      [clientId, script.version, testCallId ?? null, now],
    );
    await db.query(
      `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'approval', $2, $3)`,
      [clientId, hash, expires],
    );
    await applyTransition(db, { clientId, to: "awaiting_approval", actor: "system:test-call" });
  });
  const to = receptionistConfig.adminApprovalEmail || receptionistConfig.adminEmail;
  if (to && send) {
    const base = receptionistConfig.publicBaseUrl;
    const link = `${base}/amber/approval?t=${encodeURIComponent(token)}`;
    const details = await loadClientContactDetails(pool, clientId);
    await send({
      to,
      subject: "Please approve a new receptionist",
      text: [
        "A school is ready for your approval. Opening this link does not approve anything.",
        link,
        "",
        formatClientDetails(details),
        "",
        script.greeting,
        "",
        "Approve, request changes, or reject on the page.",
      ].join("\n"),
    });
  }
  return { token };
}

export function approvalCsrf(token: string, key: Buffer): string {
  return crypto.createHmac("sha256", key).update(`approval:${token}`).digest("base64url");
}

export function approvalCsrfMatches(token: string, key: Buffer, given: string): boolean {
  const expected = approvalCsrf(token, key);
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export type ApprovalDecision = "approved" | "changes_requested" | "rejected";

export async function decideApproval(
  pool: pg.Pool,
  input: {
    token: string;
    decision: ApprovalDecision;
    note: string;
    key: Buffer;
    now: Date;
    stripe?: StripeGateway;
    sendMail?: (message: { to: string; subject: string; text: string }) => Promise<void> | void;
  },
): Promise<{ ok: true; clientId: string } | { ok: false; reason: string }> {
  const found = await pool.query<{ id: string; client_id: string; expires_at: Date; used_at: Date | null }>(
    `select id, client_id, expires_at, used_at from magic_links where token_hash = $1 and purpose = 'approval'`,
    [hashToken(input.token)],
  );
  const link = found.rows[0];
  if (!link?.client_id) return { ok: false, reason: "This link is not valid." };
  if (link.used_at) return { ok: false, reason: "This link has already been used." };
  if (new Date(link.expires_at).getTime() <= input.now.getTime()) return { ok: false, reason: "This link has expired." };

  const approval = await pool.query<{ id: string; script_version: number }>(
    `select id, script_version from approvals where client_id = $1 and decision is null order by requested_at desc limit 1`,
    [link.client_id],
  );
  const row = approval.rows[0];
  if (!row) return { ok: false, reason: "There is nothing waiting for approval." };

  await withTransaction(pool, async (db) => {
    await db.query(`update magic_links set used_at = $2 where id = $1`, [link.id, input.now]);
    await db.query(
      `update approvals set decision = $2, decided_at = $3, decided_by = 'grant', notes = $4 where id = $1`,
      [row.id, input.decision, input.now, input.note || null],
    );
    if (input.decision === "approved") {
      await db.query(`update script_versions set approved_at = $3 where client_id = $1 and version = $2`, [
        link.client_id,
        row.script_version,
        input.now,
      ]);
      await db.query(`update clients set approved_at = $2, approved_by = 'grant', updated_at = now() where id = $1`, [
        link.client_id,
        input.now,
      ]);
      await applyTransition(db, { clientId: link.client_id, to: "active", actor: "grant" });
    } else if (input.decision === "changes_requested") {
      await applyTransition(db, { clientId: link.client_id, to: "provisioning", actor: "grant", meta: { note: input.note } });
    } else {
      await applyTransition(db, { clientId: link.client_id, to: "rejected", actor: "grant" });
    }
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('grant', 'approval_decision', $1, $2::jsonb)`,
      [link.client_id, JSON.stringify({ decision: input.decision })],
    );
  });
  // Card-backed trials only; both are no-ops for every other client and never undo the decision.
  if (input.decision === "approved") {
    await startTrialAtGoLive(pool, { clientId: link.client_id, now: input.now, gateway: input.stripe, send: input.sendMail });
  } else if (input.decision === "rejected") {
    await cancelRejectedTrial(pool, { clientId: link.client_id, now: input.now, gateway: input.stripe, send: input.sendMail });
  }
  return { ok: true, clientId: link.client_id };
}

const PRIVACY_POLICY_URL = "https://drivingschoolsolutions.co.uk/privacy-policy/";
const TERMS_URL = "https://drivingschoolsolutions.co.uk/terms-and-conditions/";

export function welcomeOnTrial(input: {
  trialEndsAt: Date | string | null;
  trialCardRequired: boolean;
  trialConvertedAt: Date | string | null;
  trialCancelledAt: Date | string | null;
  now: Date;
}): boolean {
  if (input.trialConvertedAt || input.trialCancelledAt) return false;
  if (input.trialCardRequired) return true;
  const ends = input.trialEndsAt ? new Date(input.trialEndsAt) : null;
  return isOnTrial({ trial_ends_at: ends }, input.now);
}

export function welcomeEmail(input: {
  school: string;
  assistant: string;
  number: string;
  greeting: string;
  plan: string;
  trial?: boolean;
}): { subject: string; text: string; html: string } {
  const minutes = receptionistConfig.trialMinutes;
  const usage = input.trial
    ? `Enquiries are emailed to the addresses you nominated. You are on a free trial. After the trial, your plan is ${input.plan}. The trial includes ${minutes} minutes. When those minutes are used, AI Call Assist takes a short message until the paid plan starts. Top-up packs are not available during the trial.`
    : `Enquiries are emailed to the addresses you nominated. Your plan is ${input.plan}. When the included minutes are used, extra minutes are counted at the plan rate unless you set a spending limit. We email a top-up link when you have used 80% of your included minutes, and again when those minutes are used.`;
  const legalText = `Calls are transcribed so we can follow up on the caller's enquiry. AI Call Assist itself does not keep call audio and keeps transcripts for 30 days. Our AI provider, xAI, by default keeps the inputs and outputs of its service for up to 30 days for abuse and security auditing, and longer only in limited cases such as a legal requirement or suspected abuse. xAI does not use them to train its models without permission. Driving School Solutions acts as your processor. You can read the privacy policy at ${PRIVACY_POLICY_URL} and the terms and conditions at ${TERMS_URL}. The data-processing terms are on the Driving School Solutions website.`;
  const paragraphs = [
    `Hello,`,
    `${input.assistant} is ready for ${input.school}. The number to forward calls to, and to put on cards and ads, is ${input.number}.`,
    input.greeting,
    usage,
    legalText,
    `You may want to tell your pupils that an AI receptionist will answer and that calls are transcribed so you can follow up on their enquiry.`,
    `To change a detail, reply to this email.`,
  ];
  return {
    subject: `Your receptionist is ready, ${input.school}`,
    text: paragraphs.join("\n\n"),
    html: welcomeHtml(paragraphs),
  };
}

function welcomeHtml(paragraphs: string[]): string {
  const body = paragraphs
    .map((paragraph) => `<p>${linkLegal(escapeHtml(paragraph))}</p>`)
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <title>Your receptionist is ready</title>
</head>
<body>
${body}
</body>
</html>`;
}

function linkLegal(escaped: string): string {
  return escaped
    .replace(
      `privacy policy at ${PRIVACY_POLICY_URL}`,
      `<a href="${PRIVACY_POLICY_URL}">privacy policy</a>`,
    )
    .replace(
      `terms and conditions at ${TERMS_URL}`,
      `<a href="${TERMS_URL}">terms and conditions</a>`,
    );
}
