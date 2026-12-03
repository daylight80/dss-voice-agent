/**
 * Every query for a client's data. Each one is scoped by client id, so one
 * school can never read another's rows.
 */

import type { CallerMemory } from "../../caller-memory.js";
import { decryptSecret } from "../db/crypto.js";
import { withTransaction, type Pool, type PoolClient } from "../db/pool.js";
import type { Script } from "../script/render.js";

export type ClientStatus =
  | "onboarding" | "details_submitted" | "provisioning" | "provisioning_blocked" | "testing"
  | "awaiting_approval" | "active" | "paused" | "payment_failed" | "cancelling" | "rejected" | "closed";

export type CalledClient = {
  id: string;
  status: ClientStatus;
  voice: string;
  assistantName: string;
  transferNumber: string | null;
  retentionDays: number;
  facts: unknown;
  number: string;
  webhookSecret: string;
};

export type StoredScript = { greeting: string; instructions: string; keyterms: string[]; facts: unknown };

/** The client and the number registered with xAI for it. */
export async function findCalledClient(pool: Pool, clientId: string, key: Buffer): Promise<CalledClient | undefined> {
  const result = await pool.query(
    `select c.id, c.status, c.voice, c.assistant_name, c.transfer_number, c.retention_days, c.facts,
            n.e164, n.xai_webhook_secret_enc
       from clients c
       join client_numbers n on n.client_id = c.id
      where c.id = $1 and n.status in ('registered', 'active') and n.released_at is null
        and n.xai_webhook_secret_enc is not null
      order by n.created_at desc
      limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    id: row.id,
    status: row.status,
    voice: row.voice,
    assistantName: row.assistant_name ?? "Assistant",
    transferNumber: row.transfer_number,
    retentionDays: row.retention_days,
    facts: row.facts,
    number: row.e164,
    webhookSecret: decryptSecret(row.xai_webhook_secret_enc, key),
  };
}

export async function isOwnNumber(pool: Pool, e164: string): Promise<boolean> {
  const result = await pool.query("select 1 from client_numbers where e164 = $1 and released_at is null", [e164]);
  return result.rowCount !== 0;
}

/** Live calls use the latest approved script. Test calls use the latest one, approved or not. */
export async function latestScript(pool: Pool, clientId: string, approvedOnly: boolean): Promise<StoredScript | undefined> {
  const result = await pool.query(
    `select greeting, instructions, keyterms, facts_snapshot as facts from script_versions
      where client_id = $1 and (not $2::boolean or approved_at is not null)
      order by version desc limit 1`,
    [clientId, approvedOnly],
  );
  return result.rows[0];
}

export async function saveScriptVersion(pool: Pool, clientId: string, script: Script): Promise<number> {
  return withTransaction(pool, async (db) => {
    // Locking the client stops two renders taking the same version number.
    await db.query("select 1 from clients where id = $1 for update", [clientId]);
    const result = await db.query(
      `insert into script_versions (client_id, version, greeting, instructions, keyterms, facts_snapshot)
       select $1::uuid, coalesce(max(version), 0) + 1, $2, $3, $4::text[], $5::jsonb
         from script_versions where client_id = $1
       returning version`,
      [clientId, script.greeting, script.instructions, script.keyterms, JSON.stringify(script.facts)],
    );
    return result.rows[0].version;
  });
}

export type NewCall = {
  clientId: string;
  xaiCallId: string;
  from?: string;
  to: string;
  isTest: boolean;
  startedAt: Date;
  retentionDays: number;
};

const purgeAt = (from: Date, days: number) => new Date(from.getTime() + days * 86_400_000);

/** Returns the new row's id, or undefined if this call was already recorded. */
export async function startCall(pool: Pool, call: NewCall): Promise<string | undefined> {
  const result = await pool.query(
    `insert into calls (client_id, xai_call_id, from_e164, to_e164, is_test, started_at, purge_after)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (xai_call_id) do nothing
     returning id`,
    [call.clientId, call.xaiCallId, call.from ?? null, call.to, call.isTest, call.startedAt, purgeAt(call.startedAt, call.retentionDays)],
  );
  return result.rows[0]?.id;
}

/** Returns false if the call had already been written up. */
export async function finishCall(
  db: Pool | PoolClient,
  clientId: string,
  callRowId: string,
  end: { endedAt: Date; durationSeconds: number; billableMinutes: number; outcome: string; transcript: string[] },
): Promise<boolean> {
  const result = await db.query(
    `update calls set ended_at = $3, duration_seconds = $4, billable_minutes = $5, outcome = $6, transcript = $7::jsonb
      where id = $1 and client_id = $2 and ended_at is null`,
    [callRowId, clientId, end.endedAt, end.durationSeconds, end.billableMinutes, end.outcome, JSON.stringify(end.transcript)],
  );
  return result.rowCount === 1;
}

export type NewLead = {
  clientId: string;
  callRowId: string;
  type: "lead" | "callback" | "message";
  isTest: boolean;
  name?: string;
  phone?: string;
  email?: string;
  details: Record<string, string | boolean>;
  retentionDays: number;
  /** Do not email it before this. Absent: at once. */
  emailDueAt?: Date;
};

export async function saveLead(pool: Pool, lead: NewLead, now: Date): Promise<string> {
  const result = await pool.query(
    `insert into leads (client_id, call_id, type, is_test, name, phone, email, details, purge_after, email_due_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     returning id`,
    [lead.clientId, lead.callRowId, lead.type, lead.isTest, lead.name ?? null, lead.phone ?? null, lead.email ?? null,
      JSON.stringify(lead.details), purgeAt(now, lead.retentionDays), lead.emailDueAt ?? null],
  );
  return result.rows[0].id;
}

export async function recallCaller(
  pool: Pool,
  clientId: string,
  e164: string,
  retentionDays: number,
): Promise<CallerMemory | undefined> {
  const result = await pool.query(
    `select name, last_call_at from caller_memory
      where client_id = $1 and caller_e164 = $2 and last_call_at > now() - make_interval(days => $3)`,
    [clientId, e164, retentionDays],
  );
  const row = result.rows[0];
  return row ? { name: row.name, calledAt: row.last_call_at.toISOString() } : undefined;
}

export async function rememberCaller(pool: Pool, clientId: string, e164: string, name: string, at: Date): Promise<void> {
  await pool.query(
    `insert into caller_memory (client_id, caller_e164, name, last_call_at) values ($1, $2, $3, $4)
     on conflict (client_id, caller_e164) do update set name = excluded.name, last_call_at = excluded.last_call_at`,
    [clientId, e164, name, at],
  );
}
