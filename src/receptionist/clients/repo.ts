import pg from "pg";
import { assertSpendingLimitPence, type PlanKey } from "../plans.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import type { ClientFacts } from "./facts.js";
import { EFFECTIVE_AVAILABILITY_SQL } from "./availability.js";
import type { ClientStatus } from "./state.js";

export type ClientRow = {
  id: string;
  status: ClientStatus;
  plan: PlanKey;
  school_name: string | null;
  contact_name: string | null;
  contact_email: string;
  assistant_name: string | null;
  voice: string;
  voice_id: string;
  availability_override: string;
  push_notifications_enabled: boolean;
  email_notifications_enabled: boolean;
  live_view_enabled?: boolean;
  takeover_enabled?: boolean;
  transfer_number: string | null;
  notify_emails: string[];
  facts: ClientFacts | Record<string, unknown>;
  dualcontrol_linked: boolean;
  retention_days: number;
  spending_limit_pence: number | null;
  trial_ends_at: Date | null;
  trial_lapsed_at: Date | null;
  trial_card_required?: boolean;
  approved_at?: Date | null;
};

export type ActiveNumber = {
  id: string;
  e164: string;
  status: string;
  webhookSecret: string | undefined;
};

export async function insertClient(
  pool: pg.Pool,
  input: {
    plan: PlanKey;
    contactEmail: string;
    contactName?: string;
    schoolName?: string;
    assistantName?: string;
    voice?: string;
    transferNumber?: string;
    notifyEmails?: string[];
    facts?: ClientFacts;
    retentionDays?: number;
    spendingLimitPence?: number | null;
  },
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `insert into clients (
       plan, contact_email, contact_name, school_name, assistant_name, voice,
       transfer_number, notify_emails, facts, retention_days, spending_limit_pence
     ) values (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9::jsonb, $10, $11
     ) returning id`,
    [
      input.plan,
      input.contactEmail,
      input.contactName ?? null,
      input.schoolName ?? null,
      input.assistantName ?? null,
      input.voice ?? "eve",
      input.transferNumber ?? null,
      input.notifyEmails ?? [],
      JSON.stringify(input.facts ?? {}),
      input.retentionDays ?? 30,
      assertSpendingLimitPence(input.spendingLimitPence ?? null),
    ],
  );
  return result.rows[0].id;
}

export async function getClient(pool: pg.Pool, clientId: string): Promise<ClientRow | undefined> {
  const result = await pool.query<ClientRow>(
    `select id, status, plan, school_name, contact_name, contact_email, assistant_name, voice, voice_id,
            ${EFFECTIVE_AVAILABILITY_SQL} as availability_override, push_notifications_enabled, email_notifications_enabled,
            live_view_enabled, takeover_enabled,
            transfer_number, notify_emails, facts, dualcontrol_linked, retention_days,
            spending_limit_pence, trial_ends_at, trial_lapsed_at, trial_card_required, approved_at
     from clients where id = $1`,
    [clientId],
  );
  return result.rows[0];
}

export async function insertClientNumber(
  pool: pg.Pool,
  input: {
    clientId: string;
    e164: string;
    webhookSecret: string;
    encryptionKey: Buffer;
    status?: string;
    twilioNumberSid?: string;
    twilioBundleSid?: string;
  },
): Promise<string> {
  const encrypted = encryptSecret(input.webhookSecret, input.encryptionKey);
  const result = await pool.query<{ id: string }>(
    `insert into client_numbers (
       client_id, e164, twilio_number_sid, twilio_bundle_sid, xai_webhook_secret_enc, status
     ) values ($1, $2, $3, $4, $5, $6)
     returning id`,
    [
      input.clientId,
      input.e164,
      input.twilioNumberSid ?? "test-number-sid",
      input.twilioBundleSid ?? "test-bundle-sid",
      encrypted,
      input.status ?? "active",
    ],
  );
  return result.rows[0].id;
}

/** The active number for this school, with the webhook secret decrypted. */
export async function activeNumberForClient(
  pool: pg.Pool,
  clientId: string,
  encryptionKey: Buffer,
): Promise<ActiveNumber | undefined> {
  const result = await pool.query<{ id: string; e164: string; status: string; xai_webhook_secret_enc: string | null }>(
    `select id, e164, status, xai_webhook_secret_enc
     from client_numbers
     where client_id = $1 and status = 'active'
     order by created_at desc
     limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    id: row.id,
    e164: row.e164,
    status: row.status,
    webhookSecret: row.xai_webhook_secret_enc ? decryptSecret(row.xai_webhook_secret_enc, encryptionKey) : undefined,
  };
}

export async function secretCiphertext(pool: pg.Pool, numberId: string): Promise<string | null> {
  const result = await pool.query<{ xai_webhook_secret_enc: string | null }>(
    "select xai_webhook_secret_enc from client_numbers where id = $1",
    [numberId],
  );
  return result.rows[0]?.xai_webhook_secret_enc ?? null;
}

export async function insertScriptVersion(
  pool: pg.Pool,
  input: {
    clientId: string;
    greeting: string;
    instructions: string;
    keyterms: string[];
    facts: ClientFacts;
    approvedAt?: Date | null;
  },
): Promise<number> {
  const next = await pool.query<{ version: number }>(
    "select coalesce(max(version), 0) + 1 as version from script_versions where client_id = $1",
    [input.clientId],
  );
  const version = next.rows[0]?.version ?? 1;
  await pool.query(
    `insert into script_versions (client_id, version, greeting, instructions, keyterms, facts_snapshot, approved_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      input.clientId,
      version,
      input.greeting,
      input.instructions,
      input.keyterms,
      JSON.stringify(input.facts),
      input.approvedAt ?? null,
    ],
  );
  return version;
}

export type ApprovedScript = {
  version: number;
  greeting: string;
  instructions: string;
  keyterms: string[];
  facts: ClientFacts;
};

/** The newest script, approved or not. Only for a test call to a school Grant has not approved yet. */
export async function latestDraftScript(pool: pg.Pool, clientId: string): Promise<ApprovedScript | undefined> {
  const result = await pool.query<{ version: number; greeting: string; instructions: string; keyterms: string[]; facts_snapshot: ClientFacts }>(
    `select version, greeting, instructions, keyterms, facts_snapshot
     from script_versions
     where client_id = $1
     order by version desc
     limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return { version: row.version, greeting: row.greeting, instructions: row.instructions, keyterms: row.keyterms, facts: row.facts_snapshot };
}

export async function latestApprovedScript(pool: pg.Pool, clientId: string): Promise<ApprovedScript | undefined> {
  const result = await pool.query<{
    version: number;
    greeting: string;
    instructions: string;
    keyterms: string[];
    facts_snapshot: ClientFacts;
  }>(
    `select version, greeting, instructions, keyterms, facts_snapshot
     from script_versions
     where client_id = $1 and approved_at is not null
     order by version desc
     limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    version: row.version,
    greeting: row.greeting,
    instructions: row.instructions,
    keyterms: row.keyterms,
    facts: row.facts_snapshot,
  };
}

export async function insertCallRow(
  pool: pg.Pool,
  input: {
    clientId: string;
    xaiCallId: string;
    fromE164?: string;
    toE164?: string;
    isTest: boolean;
    startedAt: Date;
    purgeAfter: Date;
  },
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `insert into calls (client_id, xai_call_id, from_e164, to_e164, is_test, started_at, purge_after)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (xai_call_id) do update set xai_call_id = excluded.xai_call_id
     returning id`,
    [
      input.clientId,
      input.xaiCallId,
      input.fromE164 ?? null,
      input.toE164 ?? null,
      input.isTest,
      input.startedAt,
      input.purgeAfter,
    ],
  );
  return result.rows[0].id;
}

export async function finishCall(
  pool: pg.Pool | pg.PoolClient,
  input: {
    xaiCallId: string;
    endedAt: Date;
    durationSeconds: number;
    billableMinutes: number;
    outcome: string;
    summary: string;
    transcript: unknown;
  },
): Promise<void> {
  await pool.query(
    `update calls
     set ended_at = $2, duration_seconds = $3, billable_minutes = $4, outcome = $5, summary = $6, transcript = $7::jsonb
     where xai_call_id = $1`,
    [
      input.xaiCallId,
      input.endedAt,
      input.durationSeconds,
      input.billableMinutes,
      input.outcome,
      input.summary,
      JSON.stringify(input.transcript),
    ],
  );
}

export async function insertLead(
  pool: pg.Pool,
  input: {
    clientId: string;
    callRowId?: string;
    type: "lead" | "callback" | "message";
    isTest: boolean;
    name?: string;
    phone?: string;
    email?: string;
    details: Record<string, unknown>;
    emailedAt?: Date | null;
    purgeAfter: Date;
  },
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `insert into leads (
       client_id, call_id, type, is_test, name, phone, email, details, emailed_at, dualcontrol_status, purge_after
     ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'skipped', $10)
     returning id`,
    [
      input.clientId,
      input.callRowId ?? null,
      input.type,
      input.isTest,
      input.name ?? null,
      input.phone ?? null,
      input.email ?? null,
      JSON.stringify(input.details),
      input.emailedAt ?? null,
      input.purgeAfter,
    ],
  );
  return result.rows[0].id;
}

export async function rememberCaller(
  pool: pg.Pool,
  input: { clientId: string; callerE164: string; name: string; lastCallAt: Date },
): Promise<void> {
  await pool.query(
    `insert into caller_memory (client_id, caller_e164, name, last_call_at)
     values ($1, $2, $3, $4)
     on conflict (client_id, caller_e164)
     do update set name = excluded.name, last_call_at = excluded.last_call_at`,
    [input.clientId, input.callerE164, input.name, input.lastCallAt],
  );
}

export async function ownNumbers(pool: pg.Pool, clientId: string): Promise<string[]> {
  const result = await pool.query<{ e164: string }>(
    "select e164 from client_numbers where client_id = $1 and released_at is null",
    [clientId],
  );
  return result.rows.map((row) => row.e164);
}
