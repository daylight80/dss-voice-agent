import type pg from "pg";

export type PurgeCounts = { calls: number; leads: number; scans: number; memory: number };

export async function purgeExpired(pool: pg.Pool, now: Date): Promise<PurgeCounts> {
  const calls = await pool.query(`delete from calls where purge_after <= $1`, [now]);
  const leads = await pool.query(`delete from leads where purge_after <= $1`, [now]);
  const scans = await pool.query(`delete from scan_runs where purge_after <= $1`, [now]);
  const memory = await pool.query(
    `delete from caller_memory m
     using clients c
     where m.client_id = c.id and m.last_call_at <= $1::timestamptz - make_interval(days => c.retention_days)`,
    [now],
  );
  const counts = {
    calls: calls.rowCount ?? 0,
    leads: leads.rowCount ?? 0,
    scans: scans.rowCount ?? 0,
    memory: memory.rowCount ?? 0,
  };
  await pool.query(
    `insert into audit_log (actor, action, meta) values ('system', 'purge', $1::jsonb)`,
    [JSON.stringify(counts)],
  );
  return counts;
}

export async function eraseCaller(pool: pg.Pool, clientId: string, caller: string, actor: string): Promise<{ calls: number; leads: number; memory: number }> {
  const calls = await pool.query(`delete from calls where client_id = $1 and from_e164 = $2`, [clientId, caller]);
  const leads = await pool.query(`delete from leads where client_id = $1 and phone = $2`, [clientId, caller]);
  const memory = await pool.query(`delete from caller_memory where client_id = $1 and caller_e164 = $2`, [clientId, caller]);
  const counts = { calls: calls.rowCount ?? 0, leads: leads.rowCount ?? 0, memory: memory.rowCount ?? 0 };
  await pool.query(
    `insert into audit_log (actor, action, client_id, meta) values ($1, 'erasure', $2, $3::jsonb)`,
    [actor, clientId, JSON.stringify(counts)],
  );
  return counts;
}
