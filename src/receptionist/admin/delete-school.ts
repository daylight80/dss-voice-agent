import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import { removeConnection } from "../calendar/connections.js";
import { isReservedLiveNumber } from "../provisioning/live-number.js";

export type DeleteSchoolResult = { ok: true } | { ok: false; error: string };

// Children first. Leads and approvals point at calls, so they go before them.
const SCHOOL_TABLES = [
  "call_transcripts",
  "live_calls",
  "leads",
  "approvals",
  "calls",
  "caller_memory",
  "scan_facts",
  "scan_runs",
  "script_versions",
  "client_push_tokens",
  "client_app_sessions",
  "magic_links",
  "sessions",
  "provisioning_steps",
] as const;

type SchoolRow = {
  school_name: string | null;
  contact_email: string;
  status: string;
  stripe_subscription_id: string | null;
  subscription_status: string | null;
};

/** What must be typed to confirm. A school that never gave a name is confirmed by its email. */
export function deletionConfirmText(school: { school_name: string | null; contact_email: string }): string {
  return school.school_name?.trim() || school.contact_email;
}

/**
 * Deletes a school's data in one transaction. Billing records stay. The audit trail and the free
 * trial email and mobile stay until the retention job removes them, two years after closure. The school row is wiped rather than removed because billing points to it.
 * Nothing is changed in Stripe or Twilio.
 */
export async function deleteSchool(
  pool: pg.Pool,
  input: { clientId: string; confirm: string; actor: string },
): Promise<DeleteSchoolResult> {
  return withTransaction(pool, async (db) => {
    const id = input.clientId;
    const found = await db.query<SchoolRow>(
      `select school_name, contact_email, status, stripe_subscription_id, subscription_status
       from clients where id = $1 for update`,
      [id],
    );
    const school = found.rows[0];
    if (!school) return { ok: false, error: "That school was not found." };
    if (input.confirm.trim() !== deletionConfirmText(school)) {
      return { ok: false, error: "Type the school's name exactly to confirm." };
    }
    const planLive = school.stripe_subscription_id
      ? school.subscription_status !== "canceled"
      : ["active", "payment_failed", "cancelling"].includes(school.status);
    if (planLive) return { ok: false, error: "The plan is still active. Cancel it in Stripe first." };
    if (school.status === "provisioning") return { ok: false, error: "Set-up is still running for this school." };
    const numbers = await db.query<{ e164: string }>(
      "select e164 from client_numbers where client_id = $1 and released_at is null",
      [id],
    );
    if (numbers.rows.some((row) => isReservedLiveNumber(row.e164))) {
      return { ok: false, error: "This school uses a protected live number and cannot be deleted here." };
    }

    // Revokes the provider's access before the rows go. A failed revoke does not stop the deletion.
    await removeConnection(db, id, { actor: input.actor, forgetCalendars: true });

    for (const table of SCHOOL_TABLES) await db.query(`delete from ${table} where client_id = $1`, [id]);

    await db.query(
      `update client_numbers set status = 'released', released_at = coalesce(released_at, now()), release_after = null
       where client_id = $1`,
      [id],
    );
    await db.query(
      `update number_pool set state = 'available', held_until = null, pooled_at = now()
       where last_client_id = $1 and state in ('assigned', 'held')`,
      [id],
    );
    await db.query("update trial_history set school_key = null, website_domain = null where client_id = $1", [id]);
    await db.query(
      `update clients set
         status = 'closed', school_name = null, contact_name = null, contact_mobile = null,
         contact_email = 'deleted+' || id::text || '@invalid', assistant_name = null, transfer_number = null,
         notify_emails = '{}', facts = '{}'::jsonb, onboarding_draft = '{}'::jsonb,
         dualcontrol_form_key_enc = null, dualcontrol_linked = false, website_url = null, gbp_url = null,
         password_hash = null, cancellation_comment = null, number_hold_until = null, number_hold_reason = null,
         updated_at = now()
       where id = $1`,
      [id],
    );
    // Earlier log entries stay, without their details.
    await db.query("update audit_log set meta = '{}'::jsonb where client_id = $1", [id]);
    await db.query("insert into audit_log (actor, action, client_id) values ($1, 'school_deleted', $2)", [input.actor, id]);
    return { ok: true };
  });
}
