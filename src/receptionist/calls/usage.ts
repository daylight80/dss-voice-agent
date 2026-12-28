import pg from "pg";
import { deliverEmail } from "../../notify.js";
import type { ClientRow } from "../clients/repo.js";
import { receptionistConfig } from "../config.js";
import type { PlanKey } from "../plans.js";
import { formatPence, overagePence, topupPricePence, type TopupMinutes } from "../plans.js";
import { newToken } from "../tokens.js";

export type AnswerMode = "full" | "limited";

export type UsageAlerts = {
  applied: boolean;
  eighty: boolean;
  cap: boolean;
  spendingLimit: boolean;
  trialCard: boolean;
  usedMinutes: number;
  consumedMinutes: number;
  remainingMinutes: number;
  overageMinutes: number;
  overagePence: number;
  overageRatePence: number;
};

type PeriodRow = {
  id: string;
  allowance_minutes: number;
  used_minutes: number;
  overage_minutes: number;
  overage_pence: number;
  alert_80_sent_at: Date | null;
  alert_cap_sent_at: Date | null;
  spending_limit_hit_at: Date | null;
};

type TopupRow = {
  id: string;
  minutes: number;
  minutes_remaining: number;
  purchased_at: Date;
  expires_at: Date;
};

export type UsageMail = {
  to: string;
  bcc?: string;
  subject: string;
  text: string;
};

const EMPTY: UsageAlerts = {
  applied: false,
  eighty: false,
  cap: false,
  spendingLimit: false,
  trialCard: false,
  usedMinutes: 0,
  consumedMinutes: 0,
  remainingMinutes: 0,
  overageMinutes: 0,
  overagePence: 0,
  overageRatePence: 0,
};

/**
 * Open the allowance window M4 will create from a paid invoice.
 * The same period start is ignored on a repeat, so Stripe retries are safe.
 */
export async function openUsagePeriod(
  db: pg.Pool | pg.PoolClient,
  input: { clientId: string; periodStart: Date; periodEnd: Date; allowanceMinutes: number },
): Promise<boolean> {
  const result = await db.query(
    `insert into usage_periods (client_id, period_start, period_end, allowance_minutes)
     values ($1, $2, $3, $4)
     on conflict (client_id, period_start) do nothing
     returning id`,
    [input.clientId, input.periodStart, input.periodEnd, input.allowanceMinutes],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Record a paid top-up. The price defaults to the confirmed table.
 * Minutes last until they are used or TOPUP_EXPIRY_DAYS after purchase.
 */
export async function recordTopup(
  db: pg.Pool | pg.PoolClient,
  input: {
    clientId: string;
    plan: PlanKey;
    minutes: TopupMinutes;
    purchasedAt: Date;
    stripeCheckoutSessionId: string;
    pricePence?: number;
  },
): Promise<void> {
  const price = input.pricePence ?? topupPricePence(input.plan, input.minutes);
  const expires = addDays(input.purchasedAt, receptionistConfig.topupExpiryDays);
  await db.query(
    `insert into topups (
       client_id, minutes, price_pence, stripe_checkout_session_id, minutes_remaining, purchased_at, expires_at
     ) values ($1, $2, $3, $4, $2, $5, $6)`,
    [input.clientId, input.minutes, price, input.stripeCheckoutSessionId, input.purchasedAt, expires],
  );
}

export function isOnTrial(client: Pick<ClientRow, "trial_ends_at">, now: Date): boolean {
  if (!client.trial_ends_at) return false;
  const ends = client.trial_ends_at instanceof Date ? client.trial_ends_at : new Date(client.trial_ends_at);
  return !Number.isNaN(ends.getTime()) && ends.getTime() > now.getTime();
}

/** Full script, or the short message-only script when a limit has already been reached. */
export async function answerModeForClient(pool: pg.Pool, client: ClientRow, now = new Date()): Promise<AnswerMode> {
  const period = await loadPeriod(pool, client.id, now, false);
  if (!period) return "full";
  if (isOnTrial(client, now) && period.used_minutes >= receptionistConfig.trialMinutes) return "limited";
  if (await overageBlocked(pool, client, period, now)) return "limited";
  return "full";
}

/**
 * Draw minutes for one finished call, in the same transaction as the call row.
 * Allowance first, then the oldest unexpired top-up, then overage at the plan rate.
 * A trial never bills overage. Nothing here calls Stripe.
 */
export async function applyCallUsage(
  db: pg.PoolClient,
  input: {
    clientId: string;
    plan: PlanKey;
    minutes: number;
    now: Date;
    trial: boolean;
    spendingLimitPence: number | null;
  },
): Promise<UsageAlerts> {
  if (input.minutes <= 0) return { ...EMPTY };
  const period = await loadPeriod(db, input.clientId, input.now, true);
  if (!period) return { ...EMPTY };

  const topups = input.trial ? [] : await loadTopups(db, input.clientId, input.now);
  const allowanceCap = input.trial
    ? Math.min(period.allowance_minutes, receptionistConfig.trialMinutes)
    : period.allowance_minutes;
  let remaining = input.minutes;
  const allowanceLeft = Math.max(0, allowanceCap - period.used_minutes);
  const fromAllowance = Math.min(remaining, allowanceLeft);
  remaining -= fromAllowance;

  for (const topup of topups) {
    if (remaining === 0) break;
    const take = Math.min(remaining, topup.minutes_remaining);
    if (take <= 0) continue;
    topup.minutes_remaining -= take;
    remaining -= take;
    await db.query("update topups set minutes_remaining = $2 where id = $1", [topup.id, topup.minutes_remaining]);
  }

  const extra = input.trial || input.spendingLimitPence === 0 ? 0 : remaining;
  const rate = overagePence(input.plan);
  // Never charge past the school's cap. A limit lowered below what is owed does not reduce it.
  const uncapped = period.overage_pence + extra * rate;
  const overagePenceTotal =
    input.spendingLimitPence == null || input.spendingLimitPence === 0
      ? uncapped
      : Math.max(period.overage_pence, Math.min(uncapped, input.spendingLimitPence));
  const addedOverage = Math.ceil((overagePenceTotal - period.overage_pence) / rate);
  const usedMinutes = period.used_minutes + fromAllowance;
  const overageMinutes = period.overage_minutes + addedOverage;
  const capacity = allowanceCap + (input.trial ? 0 : topups.reduce((sum, topup) => sum + topup.minutes, 0));
  const consumed =
    usedMinutes + (input.trial ? 0 : topups.reduce((sum, topup) => sum + (topup.minutes - topup.minutes_remaining), 0));
  const atCap = capacity > 0 && consumed >= capacity;
  const atEighty = capacity > 0 && consumed * 5 >= capacity * 4;
  const eighty = atEighty && !period.alert_80_sent_at;
  const cap = !input.trial && atCap && !period.alert_cap_sent_at;
  const trialCard = input.trial && atCap && !period.alert_cap_sent_at;
  const spendingLimit =
    !input.trial &&
    !period.spending_limit_hit_at &&
    (input.spendingLimitPence === 0
      ? remaining > 0
      : limitReached(input.spendingLimitPence, overagePenceTotal));

  await db.query(
    `update usage_periods
     set used_minutes = $2,
         overage_minutes = $3,
         overage_pence = $4,
         alert_80_sent_at = case when $5::boolean then now() else alert_80_sent_at end,
         alert_cap_sent_at = case when $6::boolean then now() else alert_cap_sent_at end,
         spending_limit_hit_at = case when $7::boolean then now() else spending_limit_hit_at end
     where id = $1`,
    [period.id, usedMinutes, overageMinutes, overagePenceTotal, eighty, cap || trialCard, spendingLimit],
  );

  return {
    applied: true,
    eighty,
    cap,
    spendingLimit,
    trialCard,
    usedMinutes,
    consumedMinutes: consumed,
    remainingMinutes: Math.max(0, capacity - consumed),
    overageMinutes,
    overagePence: overagePenceTotal,
    overageRatePence: rate,
  };
}

export async function dispatchUsageAlerts(
  alerts: UsageAlerts,
  input: {
    schoolName: string;
    schoolEmails: string[];
    now: Date;
    clientId?: string;
    pool?: pg.Pool;
    cardTrial?: boolean;
    send?: (message: UsageMail) => Promise<void>;
  },
): Promise<void> {
  if (!alerts.applied) return;
  const to = input.schoolEmails.filter(Boolean).join(", ");
  if (!to) return;
  const send = input.send ?? defaultMailer;
  const school = input.schoolName || "your school";
  const rate = formatPence(alerts.overageRatePence);
  const link = input.pool && input.clientId ? await buildTopupLink(input.pool, input.clientId, input.now) : "";
  const linkLine = link
    ? `Buy a top-up pack: ${link}`
    : "A top-up pack can be bought from the link in your AI Call Assist emails when it is ready.";

  if (alerts.eighty) {
    await send({
      to,
      bcc: receptionistConfig.adminCopyEmail || undefined,
      subject: `AI Call Assist minutes: ${school} has used 80%`,
      text: [
        `${school} has used ${alerts.consumedMinutes} minutes of its allowance and top-up minutes.`,
        `${alerts.remainingMinutes} minutes are left before further time is charged at ${rate} a minute.`,
        "You can set a monthly spending limit if you want AI Call Assist to stop taking full enquiries after a set amount.",
        linkLine,
      ].join("\n\n"),
    });
  }
  if (alerts.cap) {
    await send({
      to,
      subject: `AI Call Assist minutes: ${school} has used its allowance`,
      text: [
        `${school} has used the minutes included in its plan and any top-up packs that are still in date.`,
        `Further minutes are charged at ${rate} a minute.`,
        "You can set a monthly spending limit if you want a ceiling on that extra spend.",
        linkLine,
      ].join("\n\n"),
    });
  }
  if (alerts.trialCard && input.cardTrial) {
    await send({
      to,
      subject: `Your AI Call Assist trial minutes have been used`,
      text: [
        `${school} has used the ${receptionistConfig.trialMinutes} minutes included in the free trial.`,
        "AI Call Assist can still take a short message, and will answer in full again when your plan starts at the end of the trial.",
        "You do not need to do anything. If you want to cancel before the trial ends, use the link in your trial emails.",
      ].join("\n\n"),
    });
  } else if (alerts.trialCard) {
    const card = cardLink();
    await send({
      to,
      subject: `Your AI Call Assist trial minutes have been used`,
      text: [
        `${school} has used the 30 minutes included in the free trial.`,
        "AI Call Assist can still take a short message, and will answer in full again when a card is added.",
        card
          ? `Add a card: ${card}`
          : "Reply to this email and we will send a link to add a card.",
      ].join("\n\n"),
    });
  }
  if (alerts.spendingLimit) {
    await send({
      to,
      subject: `AI Call Assist has reached the spending limit for ${school}`,
      text: [
        `${school} has reached its monthly spending limit for extra minutes.`,
        "AI Call Assist will take a short message on new calls until the next allowance period, or until the limit is raised.",
        receptionistConfig.overageChargingFrom
          ? `Extra minutes already taken are ${rate} a minute and will be added to your next invoice.`
          : `Extra minutes already taken are recorded at ${rate} a minute. They are not charged in Stripe yet.`,
      ].join("\n\n"),
    });
  }
}

/**
 * Notes a finished period's totals. stripe/overage.ts does the charging.
 */
export async function prepareOverageCharge(
  db: pg.Pool | pg.PoolClient,
  periodId: string,
): Promise<{ periodId: string; overageMinutes: number; overagePence: number; method: "unbilled_next_invoice" }> {
  const found = await db.query<{ overage_minutes: number; overage_pence: number; client_id: string }>(
    "select client_id, overage_minutes, overage_pence from usage_periods where id = $1",
    [periodId],
  );
  const row = found.rows[0];
  if (!row) throw new Error("Usage period not found");
  await db.query(
    `insert into audit_log (actor, action, client_id, meta)
     values ('system', 'overage_unbilled', $1, $2::jsonb)`,
    [
      row.client_id,
      JSON.stringify({
        periodId,
        overageMinutes: row.overage_minutes,
        overagePence: row.overage_pence,
        method: "unbilled_next_invoice",
      }),
    ],
  );
  return {
    periodId,
    overageMinutes: row.overage_minutes,
    overagePence: row.overage_pence,
    method: "unbilled_next_invoice",
  };
}

/** Email once when a top-up still has minutes and expires within 7 days. */
export async function sendTopupExpiryReminders(
  pool: pg.Pool,
  now = new Date(),
  send?: (message: UsageMail) => Promise<void>,
): Promise<number> {
  const soon = addDays(now, 7);
  const rows = await pool.query<{
    id: string;
    client_id: string;
    minutes_remaining: number;
    expires_at: Date;
    school_name: string | null;
    notify_emails: string[];
    contact_email: string;
  }>(
    `select t.id, t.client_id, t.minutes_remaining, t.expires_at, c.school_name, c.notify_emails, c.contact_email
     from topups t
     join clients c on c.id = t.client_id
     where t.minutes_remaining > 0 and t.expires_at > $1 and t.expires_at <= $2
       and not exists (
         select 1 from audit_log a
         where a.action = 'topup_expiry_reminder' and a.meta->>'topupId' = t.id::text
       )`,
    [now, soon],
  );
  const mail = send ?? defaultMailer;
  let sent = 0;
  for (const row of rows.rows) {
    const to = (row.notify_emails?.length ? row.notify_emails : [row.contact_email]).join(", ");
    await pool.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'topup_expiry_reminder', $1, $2::jsonb)`,
      [row.client_id, JSON.stringify({ topupId: row.id, minutesRemaining: row.minutes_remaining })],
    );
    await mail({
      to,
      subject: `Top-up minutes for ${row.school_name || "your school"} expire soon`,
      text: `${row.minutes_remaining} top-up minutes expire on ${row.expires_at.toISOString().slice(0, 10)}. Unused minutes are not carried past that date.`,
    });
    sent += 1;
  }
  return sent;
}

async function loadPeriod(
  db: pg.Pool | pg.PoolClient,
  clientId: string,
  now: Date,
  lock: boolean,
): Promise<PeriodRow | undefined> {
  const result = await db.query<PeriodRow>(
    `select id, allowance_minutes, used_minutes, overage_minutes, overage_pence,
            alert_80_sent_at, alert_cap_sent_at, spending_limit_hit_at
     from usage_periods
     where client_id = $1 and period_start <= $2 and period_end > $2
     order by period_start desc
     limit 1
     ${lock ? "for update" : ""}`,
    [clientId, now],
  );
  return result.rows[0];
}

async function loadTopups(db: pg.PoolClient, clientId: string, now: Date): Promise<TopupRow[]> {
  const result = await db.query<TopupRow>(
    `select id, minutes, minutes_remaining, purchased_at, expires_at
     from topups
     where client_id = $1 and expires_at > $2
     order by purchased_at, id
     for update`,
    [clientId, now],
  );
  return result.rows;
}

function limitReached(limit: number | null, overagePenceTotal: number): boolean {
  return limit != null && limit > 0 && overagePenceTotal >= limit;
}

/** £0 means the allowance and in-date top-ups can be used, and then no overage. */
async function overageBlocked(
  pool: pg.Pool,
  client: ClientRow,
  period: PeriodRow,
  now: Date,
): Promise<boolean> {
  const limit = client.spending_limit_pence;
  if (limit == null) return false;
  if (limit === 0) {
    if (period.allowance_minutes - period.used_minutes > 0) return false;
    const topups = await pool.query<{ minutes: number }>(
      `select coalesce(sum(minutes_remaining), 0)::int as minutes
       from topups where client_id = $1 and expires_at > $2`,
      [client.id, now],
    );
    return (topups.rows[0]?.minutes ?? 0) <= 0;
  }
  return limitReached(limit, period.overage_pence);
}

async function buildTopupLink(pool: pg.Pool, clientId: string, now: Date): Promise<string> {
  const base = receptionistConfig.publicBaseUrl;
  if (!base) return "";
  const { token, hash } = newToken();
  await pool.query(
    `insert into magic_links (client_id, purpose, token_hash, expires_at) values ($1, 'topup', $2, $3)`,
    [clientId, hash, addDays(now, 14)],
  );
  return `${base}/amber/topup?t=${encodeURIComponent(token)}&pack=50`;
}

function cardLink(): string {
  const base = receptionistConfig.publicBaseUrl;
  if (!base) return "";
  return `${base}/amber/checkout?plan=entry`;
}

async function defaultMailer(message: UsageMail): Promise<void> {
  await deliverEmail({
    to: message.to,
    bcc: message.bcc,
    business: "receptionist",
    subject: message.subject,
    text: message.text,
    record: { type: "usage_alert" },
    logContext: { type: "usage_alert" },
  });
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}
