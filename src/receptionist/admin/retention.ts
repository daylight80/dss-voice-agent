import type pg from "pg";
import { lockCallerData, purgeExpiredCallTranscripts } from "../companion/transcripts.js";
import { withTransaction } from "../db/pool.js";
import { deleteRemoteEntries, type EntryRow } from "../calendar/connections.js";

export type PurgeCounts = {
  calls: number;
  leads: number;
  scans: number;
  memory: number;
  transcripts: number;
  auditRecords: number;
  trialRecords: number;
};

/** Audit and free-trial records, two years after the account closed. Billing records are not touched. */
async function purgeClosedAccounts(pool: pg.Pool, now: Date): Promise<{ auditRecords: number; trialRecords: number }> {
  return withTransaction(pool, async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtext('closed-account-purge'))");
    // A record whose school is missing starts its two years when first seen.
    await db.query(
      `update audit_log a set retention_from = $1
       where a.client_id is not null and a.retention_from is null
         and not exists (select 1 from clients c where c.id = a.client_id)`,
      [now],
    );
    await db.query("update trial_history set retention_from = $1 where client_id is null and retention_from is null", [now]);
    const audit = await db.query(
      `delete from audit_log a
       where a.client_id is not null and not retention_protected(a.client_id)
         and retention_expired(
           coalesce((select c.closed_at from clients c where c.id = a.client_id), a.retention_from), $1)`,
      [now],
    );
    const trials = await db.query("delete from trial_history where trial_record_expired(client_id, retention_from, $1)", [now]);
    return { auditRecords: audit.rowCount ?? 0, trialRecords: trials.rowCount ?? 0 };
  });
}

/** A surviving lead or approval must not block the removal of the call it points at. */
async function unlinkCalls(db: pg.PoolClient, where: string, params: unknown[]): Promise<void> {
  await db.query(`update leads set call_id = null where call_id in (select id from calls where ${where})`, params);
  await db.query(`update approvals set test_call_id = null where test_call_id in (select id from calls where ${where})`, params);
}

export async function purgeExpired(pool: pg.Pool, now: Date): Promise<PurgeCounts> {
  const { calls, leads } = await withTransaction(pool, async (db) => {
    const leads = await db.query(`delete from leads where purge_after <= $1`, [now]);
    await unlinkCalls(db, "purge_after <= $1", [now]);
    const calls = await db.query(`delete from calls where purge_after <= $1`, [now]);
    return { calls, leads };
  });
  await pool.query("delete from calendar_entries where purge_after <= $1", [now]);
  await pool.query("delete from calendar_connect_requests where used_at is not null or expires_at <= $1", [now]);
  await pool.query("delete from calendar_pending_connections where expires_at <= $1", [now]);
  const scans = await pool.query(`delete from scan_runs where purge_after <= $1`, [now]);
  const memory = await pool.query(
    `delete from caller_memory m
     using clients c
     where m.client_id = c.id and m.last_call_at <= $1::timestamptz - make_interval(days => c.retention_days)`,
    [now],
  );
  // A live row left behind by a crash. Live rows are hidden after 30 minutes anyway.
  await pool.query("delete from live_calls where updated_at < $1::timestamptz - interval '1 day'", [now]);
  const transcripts = await purgeExpiredCallTranscripts(pool, now);
  const counts = {
    calls: calls.rowCount ?? 0,
    leads: leads.rowCount ?? 0,
    scans: scans.rowCount ?? 0,
    memory: memory.rowCount ?? 0,
    transcripts,
    ...(await purgeClosedAccounts(pool, now)),
  };
  await pool.query(
    `insert into audit_log (actor, action, meta) values ('system', 'purge', $1::jsonb)`,
    [JSON.stringify(counts)],
  );
  return counts;
}

export type EraseCounts = {
  calls: number;
  leads: number;
  memory: number;
  transcripts: number;
  calendarEntries?: number;
  calendarEntriesNotRemoved?: number;
};

/** Removes one caller from one school, all or nothing. Copies already emailed or sent elsewhere are not reached. */
export async function eraseCaller(pool: pg.Pool, clientId: string, caller: string, actor: string): Promise<EraseCounts> {
  if (!caller.trim()) return { calls: 0, leads: 0, memory: 0, transcripts: 0 };
  // Their provisional events come off the school's calendar first, outside the transaction.
  const entries = await pool.query<EntryRow>(
    `select id, provider_event_id from calendar_entries
     where client_id = $1 and (caller_phone = $2
       or lead_id in (select id from leads where client_id = $1 and phone = $2)
       or call_id in (select id from calls where client_id = $1 and from_e164 = $2))`,
    [clientId, caller],
  );
  const notRemoved = await deleteRemoteEntries(pool, clientId, entries.rows);
  return withTransaction(pool, async (db) => {
    await lockCallerData(db, clientId);
    const found = await db.query<{ sid: string }>(
      `select xai_call_id as sid from calls where client_id = $1 and from_e164 = $2
       union select call_sid from call_transcripts where client_id = $1 and caller_number = $2
       union select call_sid from live_calls where client_id = $1 and caller_number = $2`,
      [clientId, caller],
    );
    const sids = found.rows.map((row) => row.sid);
    await db.query("delete from calendar_entries where id = any($1)", [entries.rows.map((row) => row.id)]);
    const matching = "client_id = $1 and (call_sid = any($3) or caller_number = $2)";
    const transcripts = await db.query(`delete from call_transcripts where ${matching}`, [clientId, caller, sids]);
    await db.query(`delete from live_calls where ${matching}`, [clientId, caller, sids]);
    const leads = await db.query(`delete from leads where client_id = $1 and phone = $2`, [clientId, caller]);
    const theirCalls = "client_id = $1 and (xai_call_id = any($3) or from_e164 = $2)";
    await unlinkCalls(db, theirCalls, [clientId, caller, sids]);
    const calls = await db.query(`delete from calls where ${theirCalls}`, [clientId, caller, sids]);
    const memory = await db.query(`delete from caller_memory where client_id = $1 and caller_e164 = $2`, [clientId, caller]);
    const counts = {
      calls: calls.rowCount ?? 0,
      leads: leads.rowCount ?? 0,
      memory: memory.rowCount ?? 0,
      transcripts: transcripts.rowCount ?? 0,
      ...(entries.rows.length ? { calendarEntries: entries.rows.length } : {}),
      ...(notRemoved ? { calendarEntriesNotRemoved: notRemoved } : {}),
    };
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ($1, 'erasure', $2, $3::jsonb)`,
      [actor, clientId, JSON.stringify(counts)],
    );
    return counts;
  });
}

/** Once at start, then daily. Logs counts only. */
export function startRetentionJob(pool: pg.Pool, everyMs = 24 * 60 * 60 * 1000): () => void {
  const run = () => {
    void purgeExpired(pool, new Date())
      .then((counts) => console.log("[retention] purge", counts))
      .catch((err: unknown) => {
        console.error("[retention] purge failed", err instanceof Error ? err.message : "error");
      });
  };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
