import pg from "pg";
import { receptionistConfig } from "../config.js";
import { applyTransition, canTransition, type ClientStatus } from "../clients/state.js";
import type { ReceptionistMail } from "../runtime.js";
import type { StripeGateway } from "./gateway.js";
import { newToken } from "../tokens.js";

/** Grant's admin action. The Customer Portal is what a school uses. The admin page is a later milestone. */
export async function requestCancelAtPeriodEnd(gateway: StripeGateway, subscriptionId: string): Promise<void> {
  await gateway.cancelAtPeriodEnd(subscriptionId);
}

export async function noteCancellation(
  db: pg.PoolClient,
  clientId: string,
  input: { cancelAtPeriodEnd: boolean; feedback: string | null; comment: string | null },
): Promise<void> {
  const found = await db.query<{ status: ClientStatus }>("select status from clients where id = $1 for update", [clientId]);
  const row = found.rows[0];
  if (!row) return;
  if (input.cancelAtPeriodEnd) {
    await db.query(
      `update clients set cancellation_reason = $2, cancellation_comment = $3, updated_at = now() where id = $1`,
      [clientId, input.feedback, input.comment],
    );
    if (canTransition(row.status, "cancelling")) {
      await applyTransition(db, { clientId, to: "cancelling", actor: "system", meta: { reason: "cancel_at_period_end" } });
    }
    return;
  }
  if (row.status === "cancelling" && canTransition(row.status, "active")) {
    await db.query(
      `update clients set cancellation_reason = null, cancellation_comment = null, updated_at = now() where id = $1`,
      [clientId],
    );
    await applyTransition(db, { clientId, to: "active", actor: "system", meta: { reason: "cancellation_withdrawn" } });
  }
}

/** The subscription has ended. Ignore a delete for a subscription the client has already replaced. */
export async function closeSubscription(
  db: pg.PoolClient,
  clientId: string,
  subscriptionId: string,
  now: Date,
  reason: { feedback: string | null; comment: string | null; holdDays?: number },
): Promise<void> {
  const found = await db.query<{ status: ClientStatus; stripe_subscription_id: string | null }>(
    "select status, stripe_subscription_id from clients where id = $1 for update",
    [clientId],
  );
  const row = found.rows[0];
  if (!row || (subscriptionId && row.stripe_subscription_id && row.stripe_subscription_id !== subscriptionId)) return;
  if (reason.feedback || reason.comment) {
    await db.query(
      `update clients set cancellation_reason = coalesce($2, cancellation_reason), cancellation_comment = coalesce($3, cancellation_comment), updated_at = now() where id = $1`,
      [clientId, reason.feedback, reason.comment],
    );
  }
  let status = row.status;
  if (status === "active" && canTransition(status, "cancelling")) {
    await applyTransition(db, { clientId, to: "cancelling", actor: "system", meta: { reason: "subscription_deleted" } });
    status = "cancelling";
  }
  if (canTransition(status, "closed")) {
    await applyTransition(db, { clientId, to: "closed", actor: "system", meta: { reason: "subscription_deleted" } });
  }
  const until = addDays(now, reason.holdDays ?? receptionistConfig.numberPoolHoldDays);
  await db.query(
    `update clients set number_hold_until = $2, number_hold_reason = 'cancellation', subscription_status = 'canceled', updated_at = now() where id = $1`,
    [clientId, until],
  );
  await holdNumber(db, clientId, until);
}

export async function recordPaymentFailed(db: pg.PoolClient, clientId: string, now: Date): Promise<ReceptionistMail[]> {
  const found = await db.query<{
    status: ClientStatus;
    payment_failed_at: Date | null;
    contact_email: string;
    school_name: string | null;
  }>(
    "select status, payment_failed_at, contact_email, school_name from clients where id = $1 for update",
    [clientId],
  );
  const row = found.rows[0];
  if (!row) return [];
  if (!row.payment_failed_at) {
    await db.query("update clients set payment_failed_at = $2, updated_at = now() where id = $1", [clientId, now]);
  }
  if (row.status === "active" && canTransition(row.status, "payment_failed")) {
    await applyTransition(db, { clientId, to: "payment_failed", actor: "system", meta: { reason: "invoice_payment_failed" } });
  }
  const already = await db.query(
    "select 1 from audit_log where client_id = $1 and action = 'payment_failed_notice'",
    [clientId],
  );
  if ((already.rowCount ?? 0) > 0) return [];
  await db.query(
    `insert into audit_log (actor, action, client_id, meta) values ('system', 'payment_failed_notice', $1, '{}'::jsonb)`,
    [clientId],
  );
  const school = row.school_name || "your school";
  const portal = await billingLink(db, clientId, now);
  const grant = receptionistConfig.adminEmail || receptionistConfig.adminApprovalEmail;
  const notices: ReceptionistMail[] = [
    {
      to: row.contact_email,
      subject: `Payment failed for ${school}`,
      text: [
        `A payment for ${school} did not go through.`,
        `AI Call Assist keeps answering for ${receptionistConfig.paymentFailedGraceDays} days while the payment is retried.`,
        portal ? `Update the card:\n\n${portal}` : "Reply to this email and we will send a link to update the card.",
      ].join("\n\n"),
    },
  ];
  if (grant) {
    notices.push({
      to: grant,
      subject: `Payment failed: ${school}`,
      text: `A payment for ${school} failed. AI Call Assist keeps answering for ${receptionistConfig.paymentFailedGraceDays} days.\n\nClient: ${clientId}`,
    });
  }
  return notices;
}

export async function resumePaidClient(db: pg.PoolClient, clientId: string): Promise<void> {
  const found = await db.query<{ status: ClientStatus; number_hold_reason: string | null }>(
    "select status, number_hold_reason from clients where id = $1 for update",
    [clientId],
  );
  const row = found.rows[0];
  if (!row) return;
  const failed = row.status === "payment_failed" || (row.status === "paused" && row.number_hold_reason === "payment_failed");
  if (!failed) return;
  await db.query(
    `update clients
     set payment_failed_at = null, subscription_status = 'active',
         number_hold_until = case when number_hold_reason = 'payment_failed' then null else number_hold_until end,
         number_hold_reason = case when number_hold_reason = 'payment_failed' then null else number_hold_reason end,
         updated_at = now()
     where id = $1`,
    [clientId],
  );
  await db.query(
    `update number_pool set state = 'assigned', held_until = null where state = 'held' and last_client_id = $1`,
    [clientId],
  );
  if (canTransition(row.status, "active")) {
    await applyTransition(db, { clientId, to: "active", actor: "system", meta: { reason: "invoice_paid" } });
  }
}

/** Day 8 pause, then the 30-day hold, then the number returns to the pool. */
export async function expireFailedPayments(db: pg.PoolClient, now: Date): Promise<ReceptionistMail[]> {
  const grace = addDays(now, -receptionistConfig.paymentFailedGraceDays);
  const due = await db.query<{ id: string; contact_email: string; school_name: string | null; status: ClientStatus }>(
    `select id, contact_email, school_name, status from clients
     where status = 'payment_failed' and payment_failed_at <= $1
       and not exists (select 1 from audit_log a where a.client_id = clients.id and a.action = 'payment_paused')
     for update`,
    [grace],
  );
  const notices: ReceptionistMail[] = [];
  for (const row of due.rows) {
    const until = addDays(now, receptionistConfig.failedPaymentNumberHoldDays);
    await db.query(
      `update clients set number_hold_until = $2, number_hold_reason = 'payment_failed', updated_at = now() where id = $1`,
      [row.id, until],
    );
    await holdNumber(db, row.id, until);
    if (canTransition(row.status, "paused")) {
      await applyTransition(db, { clientId: row.id, to: "paused", actor: "system", meta: { reason: "payment_grace_ended" } });
    }
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'payment_paused', $1, '{}'::jsonb)`,
      [row.id],
    );
    const school = row.school_name || "your school";
    notices.push({
      to: row.contact_email,
      subject: `AI Call Assist has paused for ${school}`,
      text: `AI Call Assist has paused for ${school} because the payment is still outstanding. The number is held for ${receptionistConfig.failedPaymentNumberHoldDays} days.`,
    });
    const grant = receptionistConfig.adminEmail || receptionistConfig.adminApprovalEmail;
    if (grant) {
      notices.push({
        to: grant,
        subject: `AI Call Assist paused: ${school}`,
        text: `AI Call Assist has paused for ${school} after the payment grace. The number is held for ${receptionistConfig.failedPaymentNumberHoldDays} days.\n\nClient: ${row.id}`,
      });
    }
  }

  const finished = await db.query<{ id: string; contact_email: string; school_name: string | null; status: ClientStatus }>(
    `select id, contact_email, school_name, status from clients
     where number_hold_reason = 'payment_failed' and number_hold_until <= $1 and status = 'paused'
       and not exists (select 1 from audit_log a where a.client_id = clients.id and a.action = 'payment_number_returned')
     for update`,
    [now],
  );
  for (const row of finished.rows) {
    if (canTransition(row.status, "closed")) {
      await applyTransition(db, { clientId: row.id, to: "closed", actor: "system", meta: { reason: "payment_hold_ended" } });
    }
    await releaseNumber(db, row.id, now);
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'payment_number_returned', $1, '{}'::jsonb)`,
      [row.id],
    );
    notices.push({
      to: row.contact_email,
      subject: "AI Call Assist number returned",
      text: `The number for ${row.school_name || "your school"} has been returned to the pool because the payment was not completed.`,
    });
  }

  const cancelled = await db.query<{ id: string }>(
    `select id from clients
     where number_hold_reason = 'cancellation' and number_hold_until <= $1
       and not exists (select 1 from audit_log a where a.client_id = clients.id and a.action = 'cancellation_number_returned')
     for update`,
    [now],
  );
  for (const row of cancelled.rows) {
    await releaseNumber(db, row.id, now);
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'cancellation_number_returned', $1, '{}'::jsonb)`,
      [row.id],
    );
  }
  return notices;
}

export async function billingLink(db: pg.Pool | pg.PoolClient, clientId: string, now: Date): Promise<string> {
  const base = receptionistConfig.publicBaseUrl;
  if (!base) return "";
  const { token, hash } = newToken();
  await db.query(
    `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'billing', $2, $3)`,
    [clientId, hash, addDays(now, 14)],
  );
  return `${base}/amber/billing/portal?t=${encodeURIComponent(token)}`;
}

export async function holdNumber(db: pg.PoolClient, clientId: string, until: Date): Promise<void> {
  await db.query(
    `update number_pool set state = 'held', held_until = $2, last_client_id = $1
     where id in (select pool_id from client_numbers where client_id = $1 and pool_id is not null)
        or (last_client_id = $1 and state = 'assigned')`,
    [clientId, until],
  );
}

export async function releaseNumber(db: pg.PoolClient, clientId: string, now: Date): Promise<void> {
  await db.query(
    `update number_pool set state = 'available', held_until = null, pooled_at = $2
     where last_client_id = $1 and state = 'held'`,
    [clientId, now],
  );
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}
