import type pg from "pg";
import { purgeExpiredCallTranscripts } from "../companion/transcripts.js";
import { withTransaction } from "../db/pool.js";

export type PurgeCounts = { calls: number; leads: number; scans: number; memory: number; transcripts: number };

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
  };
  await pool.query(
    `insert into audit_log (actor, action, meta) values ('system', 'purge', $1::jsonb)`,
    [JSON.stringify(counts)],
  );
  return counts;
}

export async function eraseCaller(pool: pg.Pool, clientId: string, caller: string, actor: string): Promise<{ calls: number; leads: number; memory: number }> {
  const { calls, leads } = await withTransaction(pool, async (db) => {
    const leads = await db.query(`delete from leads where client_id = $1 and phone = $2`, [clientId, caller]);
    await unlinkCalls(db, "client_id = $1 and from_e164 = $2", [clientId, caller]);
    const calls = await db.query(`delete from calls where client_id = $1 and from_e164 = $2`, [clientId, caller]);
    return { calls, leads };
  });
  const memory = await pool.query(`delete from caller_memory where client_id = $1 and caller_e164 = $2`, [clientId, caller]);
  const counts = { calls: calls.rowCount ?? 0, leads: leads.rowCount ?? 0, memory: memory.rowCount ?? 0 };
  await pool.query(
    `insert into audit_log (actor, action, client_id, meta) values ($1, 'erasure', $2, $3::jsonb)`,
    [actor, clientId, JSON.stringify(counts)],
  );
  return counts;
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
