/** Deleting data and numbers that are no longer needed, and watching for odd call volumes. */

import { toE164 } from "../../caller-number.js";
import type { SendEmail } from "../calls/usage.js";
import { applyTransition } from "../clients/state.js";
import { withTransaction, type Pool, type PoolClient } from "../db/pool.js";
import { PLANS, type PlanKey } from "../plans.js";
import type { TwilioApi } from "../provisioning/twilio.js";
import type { XaiPhones } from "../provisioning/xai.js";

const DAY_MS = 86_400_000;

const audit = (db: Pool | PoolClient, actor: string, action: string, clientId: string | null, counts: object) =>
  db.query("insert into audit_log (actor, action, client_id, meta) values ($1, $2, $3, $4)",
    [actor, action, clientId, JSON.stringify(counts)]);

/** Delete these calls and every enquiry made on them or named in `leadIds`. */
async function removeCalls(db: PoolClient, callIds: string[], leadIds: string[]) {
  const leads = await db.query("delete from leads where id = any($1::uuid[]) or call_id = any($2::uuid[])",
    [leadIds, callIds]);
  await db.query("update approvals set test_call_id = null where test_call_id = any($1::uuid[])", [callIds]);
  const calls = await db.query("delete from calls where id = any($1::uuid[])", [callIds]);
  return { calls: calls.rowCount ?? 0, leads: leads.rowCount ?? 0 };
}

const ids = (result: { rows: Array<{ id: string }> }) => result.rows.map((row) => row.id);

export async function purgeExpired(pool: Pool, now: Date) {
  return withTransaction(pool, async (db) => {
    const removed = await removeCalls(
      db,
      ids(await db.query("select id from calls where purge_after <= $1", [now])),
      ids(await db.query("select id from leads where purge_after <= $1", [now])),
    );
    const memory = await db.query(
      `delete from caller_memory m using clients c
        where c.id = m.client_id and m.last_call_at <= $1::timestamptz - make_interval(days => c.retention_days)`,
      [now],
    );
    const counts = { ...removed, callerMemory: memory.rowCount ?? 0 };
    await audit(db, "system", "purge", null, counts);
    return counts;
  });
}

/** Everything held about one caller of one school: the calls, enquiries and remembered name. */
async function callerRows(db: Pool | PoolClient, clientId: string, number: string) {
  const e164 = toE164(number);
  if (!e164) throw new Error("that is not a phone number");
  // Enquiry numbers are kept as they were said, so they are compared once normalised.
  const leads = await db.query<{ id: string; call_id: string | null; phone: string | null; from_e164: string | null }>(
    "select l.id, l.call_id, l.phone, k.from_e164 from leads l left join calls k on k.id = l.call_id where l.client_id = $1",
    [clientId],
  );
  const mine = leads.rows.filter((row) => row.from_e164 === e164 || toE164(row.phone ?? "") === e164);
  const calls = await db.query<{ id: string }>(
    "select id from calls where client_id = $1 and (from_e164 = $2 or id = any($3::uuid[]))",
    [clientId, e164, mine.map((row) => row.call_id).filter(Boolean)],
  );
  return { e164, leadIds: mine.map((row) => row.id), callIds: ids(calls) };
}

export async function exportCaller(pool: Pool, clientId: string, number: string) {
  const { e164, leadIds, callIds } = await callerRows(pool, clientId, number);
  const rows = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rows;
  await audit(pool, "grant", "caller_exported", clientId, { calls: callIds.length, leads: leadIds.length });
  return {
    number: e164,
    calls: await rows(
      "select started_at, ended_at, from_e164, outcome, summary, transcript from calls where id = any($1::uuid[])", [callIds]),
    enquiries: await rows(
      "select created_at, type, name, phone, email, details from leads where id = any($1::uuid[]) or call_id = any($2::uuid[])",
      [leadIds, callIds]),
    rememberedName: await rows(
      "select name, last_call_at from caller_memory where client_id = $1 and caller_e164 = $2", [clientId, e164]),
  };
}

export async function eraseCaller(pool: Pool, clientId: string, number: string) {
  return withTransaction(pool, async (db) => {
    const { e164, leadIds, callIds } = await callerRows(db, clientId, number);
    const removed = await removeCalls(db, callIds, leadIds);
    const memory = await db.query("delete from caller_memory where client_id = $1 and caller_e164 = $2", [clientId, e164]);
    const counts = { ...removed, callerMemory: memory.rowCount ?? 0 };
    await audit(db, "grant", "caller_erased", clientId, counts);
    return counts;
  });
}

/** For a closed school whose number is gone. Billing rows and ids stay; what describes people goes. */
export async function eraseClient(pool: Pool, clientId: string): Promise<boolean> {
  return withTransaction(pool, async (db) => {
    const found = await db.query(
      `select 1 from clients c where c.id = $1 and c.status = 'closed'
          and not exists (select 1 from client_numbers n where n.client_id = c.id and n.released_at is null)
        for update`,
      [clientId],
    );
    if (!found.rowCount) return false;
    const removed = await removeCalls(db, ids(await db.query("select id from calls where client_id = $1", [clientId])),
      ids(await db.query("select id from leads where client_id = $1", [clientId])));
    for (const table of ["caller_memory", "approvals", "script_versions", "provisioning_steps", "sessions", "magic_links"]) {
      await db.query(`delete from ${table} where client_id = $1`, [clientId]);
    }
    await db.query(
      `update clients set contact_email = 'erased', contact_name = null, school_name = null, assistant_name = null,
              transfer_number = null, notify_emails = '{}', facts = '{}', draft = null,
              dualcontrol_form_key_enc = null, updated_at = now()
        where id = $1`,
      [clientId],
    );
    await db.query("update client_numbers set xai_webhook_secret_enc = null where client_id = $1", [clientId]);
    await audit(db, "grant", "client_erased", clientId, removed);
    return true;
  });
}

export type ReleaseDeps = {
  pool: Pool;
  twilio: TwilioApi;
  xai: XaiPhones;
  dryRun: boolean;
  /** DSS's own numbers. Nothing here may ever touch them. */
  protectedNumbers: string[];
  sendEmail: SendEmail;
  notifyEmail: string;
  now: () => Date;
};

/** Give up a finished school's number. Safe to repeat after a failure part way. */
export async function releaseNumber(deps: ReleaseDeps, clientId: string): Promise<boolean> {
  const found = await deps.pool.query(
    `select n.id, n.e164, n.twilio_number_sid, n.twilio_trunk_sid, n.xai_phone_id
       from client_numbers n join clients c on c.id = n.client_id
      where c.id = $1 and c.status in ('closed', 'rejected') and n.released_at is null`,
    [clientId],
  );
  const row = found.rows[0];
  if (!row) return false;
  if (deps.protectedNumbers.includes(row.e164)) throw new Error("refusing to touch a Driving School Solutions number");
  const made = !row.twilio_number_sid.startsWith("dry-");
  // The stand-ins would report success and leave a real number being paid for.
  if (made && deps.dryRun) throw new Error("this is a real number: it cannot be released during a dry run");

  const tell = (subject: string) =>
    deps.sendEmail({
      clientId, to: deps.notifyEmail, copyGrant: false,
      subject: `Amber: ${subject}`, text: `Number: ${row.e164}\nClient id: ${clientId}`,
    }).catch((err: unknown) => console.error("[release] could not tell Grant", (err as Error).message));
  await tell("releasing a number");
  if (made) {
    const gone = (err: unknown) => {
      if (!/returned 404/.test((err as Error).message)) throw err;
    };
    if (row.xai_phone_id) await deps.xai.remove(row.xai_phone_id).catch(gone);
    await deps.twilio.release({ numberSid: row.twilio_number_sid, trunkSid: row.twilio_trunk_sid ?? undefined }).catch(gone);
  }
  await withTransaction(deps.pool, async (db) => {
    await db.query(
      "update client_numbers set status = 'released', released_at = $2, xai_webhook_secret_enc = null where id = $1",
      [row.id, deps.now()],
    );
    await applyTransition(db, clientId, "closed", { actor: "system" });
    await audit(db, "system", "number_released", clientId, {});
  });
  await tell("number released");
  return true;
}

/** Numbers of closed schools whose grace period is over. */
export async function releaseDue(deps: ReleaseDeps): Promise<void> {
  const due = await deps.pool.query<{ id: string }>(
    `select c.id from clients c join client_numbers n on n.client_id = c.id
      where c.status = 'closed' and n.released_at is null and n.release_after <= $1`,
    [deps.now()],
  );
  for (const { id } of due.rows) {
    await releaseNumber(deps, id).catch((err: unknown) =>
      console.error(`[release] client ${id} failed`, (err as Error).message));
  }
}

/** Tell Grant about a school whose last day of calls is over five times its monthly minutes. */
export async function reportUnusualUse(deps: Pick<ReleaseDeps, "pool" | "sendEmail" | "notifyEmail" | "now">): Promise<void> {
  const busy = await deps.pool.query<{ id: string; plan: PlanKey; minutes: number }>(
    `select c.id, c.plan, ceil(sum(k.duration_seconds) / 60.0)::int as minutes
       from calls k join clients c on c.id = k.client_id
      where not k.is_test and k.started_at > $1 group by c.id`,
    [new Date(deps.now().getTime() - DAY_MS)],
  );
  for (const { id, plan, minutes } of busy.rows) {
    if (minutes <= 5 * PLANS[plan].minutes) continue;
    await deps.sendEmail({
      clientId: id, to: deps.notifyEmail, copyGrant: false, subject: "Amber: unusual call volume",
      text: `${minutes} minutes of calls in the last day, on a ${PLANS[plan].minutes} minute plan. Client id: ${id}`,
    });
  }
}
