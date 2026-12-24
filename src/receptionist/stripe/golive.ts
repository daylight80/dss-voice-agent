import type pg from "pg";
import { receptionistConfig } from "../config.js";
import { formatMonthlyPrice, planByKey, type PlanKey } from "../plans.js";
import type { ReceptionistMail } from "../runtime.js";
import { billingLink } from "./billing.js";
import type { StripeGateway } from "./gateway.js";
import { cardLink } from "./trial.js";

type Send = (message: ReceptionistMail) => Promise<void> | void;

type TrialClient = {
  id: string;
  plan: PlanKey;
  contact_email: string;
  school_name: string | null;
  stripe_subscription_id: string | null;
  trial_card_required: boolean;
  trial_ends_at: Date | null;
  trial_converted_at: Date | null;
  trial_cancelled_at: Date | null;
};

const DAY = 24 * 60 * 60 * 1000;

/**
 * The card-backed trial clock starts when Grant approves the school and its number goes live, so set-up and
 * approval delays never use up the trial. Never throws: approval must stand even if Stripe is unavailable.
 */
export async function startTrialAtGoLive(
  pool: pg.Pool,
  input: { clientId: string; now: Date; gateway?: StripeGateway; send?: Send },
): Promise<void> {
  if (receptionistConfig.trialClockStart !== "go_live") return;
  const client = await loadTrialClient(pool, input.clientId);
  if (!client || !isOpenCardTrial(client)) return;
  const newEnd = new Date(input.now.getTime() + receptionistConfig.trialDays * DAY);
  try {
    if (!input.gateway?.setTrialEnd) throw new Error("Stripe is not available");
    await input.gateway.setTrialEnd(client.stripe_subscription_id as string, newEnd);
  } catch (err) {
    await audit(pool, client.id, "trial_clock_failed", { stage: "go_live", error: errorText(err) });
    await alertGrant(input.send, `AI Call Assist trial clock not started: ${schoolName(client)}`, [
      `${schoolName(client)} was approved, but the Stripe trial end could not be moved to ${formatDate(newEnd)}.`,
      "The school may be charged before its trial has run. Please move the trial end in Stripe, or cancel the subscription.",
      "",
      `Client: ${client.id}`,
    ]);
    return;
  }
  await applyTrialEnd(pool, client.id, newEnd, input.now);
  await audit(pool, client.id, "trial_clock_started", { ends: newEnd.toISOString() });
  if (!input.send) return;
  const portal = await billingLink(pool, client.id, input.now);
  const price = formatMonthlyPrice(planByKey(client.plan)?.pricePence ?? 0);
  await input.send({
    to: client.contact_email,
    subject: "Your AI Call Assist free trial has started",
    text: trialStartedAtGoLiveText(schoolName(client), receptionistConfig.trialDays, formatDate(newEnd), price, portal),
  });
}

export function trialStartedAtGoLiveText(school: string, trialDays: number, endsOn: string, price: string, portal: string): string {
  return [
    `${school} is now live, so your ${trialDays}-day free trial has started. It ends on ${endsOn}.`,
    `After that, ${price} is charged to the card you gave when you signed up. No VAT is added.`,
    portal
      ? `Cancel any time before then and you pay nothing:\n\n${portal}`
      : "Reply to this email if you want to cancel before the trial ends.",
  ].join("\n\n");
}

/** A rejected school is never charged: the subscription is cancelled and the school is told. */
export async function cancelRejectedTrial(
  pool: pg.Pool,
  input: { clientId: string; now: Date; gateway?: StripeGateway; send?: Send },
): Promise<void> {
  const client = await loadTrialClient(pool, input.clientId);
  if (!client || !client.trial_card_required || !client.stripe_subscription_id || client.trial_converted_at) return;
  try {
    if (!input.gateway) throw new Error("Stripe is not available");
    await input.gateway.cancelSubscription(client.stripe_subscription_id);
  } catch (err) {
    await audit(pool, client.id, "trial_reject_cancel_failed", { error: errorText(err) });
    await alertGrant(input.send, `AI Call Assist rejected school still subscribed: ${schoolName(client)}`, [
      `${schoolName(client)} was rejected, but its Stripe subscription could not be cancelled from here.`,
      "Please cancel it in Stripe so nothing is charged.",
      "",
      `Client: ${client.id}`,
    ]);
    return;
  }
  await pool.query("update clients set trial_cancelled_at = coalesce(trial_cancelled_at, $2), updated_at = now() where id = $1", [
    client.id,
    input.now,
  ]);
  await audit(pool, client.id, "trial_rejected_cancelled", {});
  if (!input.send) return;
  const link = cardLink();
  await input.send({
    to: client.contact_email,
    subject: "AI Call Assist set-up",
    text: [
      `${schoolName(client)} could not be set up with AI Call Assist, so your free trial has been cancelled. Nothing has been charged and nothing will be.`,
      link ? `If you would like to try again with a paid plan, you can start one here:\n\n${link}` : "Reply to this email if you have any questions.",
    ].join("\n\n"),
  });
}

/**
 * Daily. A card-backed trial that is still not approved when its end nears is extended, so no charge is
 * attempted before the school is live. Grant is told each time.
 */
export async function extendUnapprovedTrials(
  pool: pg.Pool,
  now: Date,
  gateway: StripeGateway | undefined,
  send: Send,
): Promise<void> {
  if (receptionistConfig.trialClockStart !== "go_live") return;
  const due = await pool.query<TrialClient>(
    `select id, plan, contact_email, school_name, stripe_subscription_id, trial_card_required, trial_ends_at,
            trial_converted_at, trial_cancelled_at
     from clients
     where trial_card_required and approved_at is null and stripe_subscription_id is not null
       and trial_converted_at is null and trial_cancelled_at is null and trial_blocked_reason is null
       and status not in ('rejected', 'closed') and subscription_status = 'trialing'
       and trial_ends_at <= $1`,
    [new Date(now.getTime() + 2 * DAY)],
  );
  for (const client of due.rows) {
    const base = client.trial_ends_at && client.trial_ends_at.getTime() > now.getTime() ? client.trial_ends_at : now;
    const newEnd = new Date(base.getTime() + receptionistConfig.trialDays * DAY);
    try {
      if (!gateway?.setTrialEnd) throw new Error("Stripe is not available");
      await gateway.setTrialEnd(client.stripe_subscription_id as string, newEnd);
    } catch (err) {
      await audit(pool, client.id, "trial_extend_failed", { error: errorText(err) });
      await alertGrant(send, `AI Call Assist trial could not be extended: ${schoolName(client)}`, [
        `${schoolName(client)} is not approved and its trial is about to end, but Stripe could not move the trial end.`,
        "Please extend or cancel it in Stripe before the charge date.",
        "",
        `Client: ${client.id}`,
      ]);
      continue;
    }
    await applyTrialEnd(pool, client.id, newEnd, null);
    await audit(pool, client.id, "trial_extended", { ends: newEnd.toISOString() });
    await alertGrant(send, `AI Call Assist trial extended: ${schoolName(client)}`, [
      `${schoolName(client)} is still not approved, so its trial end was moved to ${formatDate(newEnd)} to avoid a charge before it is live.`,
      "Approve or reject the school to settle it.",
      "",
      `Client: ${client.id}`,
    ]);
  }
}

async function applyTrialEnd(pool: pg.Pool, clientId: string, newEnd: Date, startedAt: Date | null): Promise<void> {
  await pool.query(
    `update clients set trial_ends_at = $2, trial_started_at = coalesce($3, trial_started_at), updated_at = now() where id = $1`,
    [clientId, newEnd, startedAt],
  );
  await pool.query(
    `update usage_periods set period_end = $2
     where id = (select id from usage_periods where client_id = $1 order by period_start limit 1)`,
    [clientId, newEnd],
  );
}

function isOpenCardTrial(client: TrialClient): boolean {
  return Boolean(
    client.trial_card_required && client.stripe_subscription_id && !client.trial_converted_at && !client.trial_cancelled_at,
  );
}

async function loadTrialClient(pool: pg.Pool, clientId: string): Promise<TrialClient | undefined> {
  const found = await pool.query<TrialClient>(
    `select id, plan, contact_email, school_name, stripe_subscription_id, trial_card_required, trial_ends_at,
            trial_converted_at, trial_cancelled_at
     from clients where id = $1`,
    [clientId],
  );
  return found.rows[0];
}

async function alertGrant(send: Send | undefined, subject: string, lines: string[]): Promise<void> {
  const to = receptionistConfig.adminEmail || receptionistConfig.adminApprovalEmail;
  if (!to || !send) return;
  try {
    await send({ to, subject, text: lines.join("\n") });
  } catch {
    // The audit row is the record if the alert cannot be sent.
  }
}

async function audit(pool: pg.Pool, clientId: string, action: string, meta: Record<string, unknown>): Promise<void> {
  await pool.query(`insert into audit_log (actor, action, client_id, meta) values ('system', $1, $2, $3::jsonb)`, [
    action,
    clientId,
    JSON.stringify(meta),
  ]);
}

function schoolName(client: { school_name: string | null }): string {
  return client.school_name || "A school";
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : "error").slice(0, 200);
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(date);
}
