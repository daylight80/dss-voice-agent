/**
 * Minutes: the plan allowance first, then top-up packs oldest first. Minutes
 * past both are recorded but never billed.
 */

import { formatLondonDay } from "../../london-time.js";
import { AGENCY } from "../../agency-facts.js";
import * as repo from "../clients/repo.js";
import type { CapBehaviour } from "../config.js";
import { withTransaction, type Pool, type PoolClient } from "../db/pool.js";
import { PLANS, type PlanKey } from "../plans.js";

/** Stripe confirms a renewal some time after the old period ends. Nobody is capped for that wait. */
const RENEWAL_WAIT_HOURS = 48;

export function billableMinutes(seconds: number, isTest: boolean): number {
  return isTest || seconds <= 0 ? 0 : Math.ceil(seconds / 60);
}

type Period = {
  id: string;
  period_end: Date;
  allowance_minutes: number;
  used_minutes: number;
};

async function periodAt(db: Pool | PoolClient, clientId: string, at: Date, lock = ""): Promise<Period | undefined> {
  const result = await db.query<Period>(
    `select id, period_end, allowance_minutes, used_minutes from usage_periods
      where client_id = $1 and period_start <= $2 and period_end > $2
      order by period_start desc limit 1 ${lock}`,
    [clientId, at],
  );
  return result.rows[0];
}

export type Balance = {
  period?: Period;
  /** Allowance plus unexpired top-up minutes, and how many of those are left. */
  total: number;
  remaining: number;
  capped: boolean;
};

export async function balance(db: Pool | PoolClient, clientId: string, at: Date): Promise<Balance> {
  const period = await periodAt(db, clientId, at);
  const topups = await db.query<{ total: number; remaining: number }>(
    `select coalesce(sum(minutes), 0)::int as total, coalesce(sum(minutes_remaining), 0)::int as remaining
       from topups where client_id = $1 and (expires_at is null or expires_at > $2)`,
    [clientId, at],
  );
  const total = (period?.allowance_minutes ?? 0) + topups.rows[0].total;
  const remaining =
    Math.max((period?.allowance_minutes ?? 0) - (period?.used_minutes ?? 0), 0) + topups.rows[0].remaining;
  let capped = remaining <= 0;
  if (capped && !period) {
    const recent = await db.query(
      `select 1 from usage_periods
        where client_id = $1 and period_end <= $2 and period_end > $2::timestamptz - make_interval(hours => $3)`,
      [clientId, at, RENEWAL_WAIT_HOURS],
    );
    capped = recent.rowCount === 0;
  }
  return { period, total, remaining, capped };
}

/** Write the call and draw its minutes in one transaction. Doing it twice draws once. */
export async function recordCall(
  pool: Pool,
  call: { clientId: string; callRowId: string; startedAt: Date; capped: boolean },
  end: Parameters<typeof repo.finishCall>[3],
): Promise<void> {
  await withTransaction(pool, async (db) => {
    const first = await repo.finishCall(db, call.clientId, call.callRowId, end);
    if (!first || end.billableMinutes === 0) return;
    // The lock makes calls ending together take turns, so a minute is never drawn twice.
    const period = await periodAt(db, call.clientId, call.startedAt, "for update");
    // No period yet: openPeriod counts this call when the renewal arrives.
    if (!period) return;

    let left = end.billableMinutes;
    const fromAllowance = Math.min(left, Math.max(period.allowance_minutes - period.used_minutes, 0));
    left -= fromAllowance;
    // A capped call is never charged to a pack, even one bought while it was running.
    if (left > 0 && !call.capped) {
      const packs = await db.query<{ id: string; minutes_remaining: number }>(
        `select id, minutes_remaining from topups
          where client_id = $1 and minutes_remaining > 0 and (expires_at is null or expires_at > $2)
          order by purchased_at, id for update`,
        [call.clientId, call.startedAt],
      );
      for (const pack of packs.rows) {
        const take = Math.min(left, pack.minutes_remaining);
        await db.query("update topups set minutes_remaining = minutes_remaining - $2 where id = $1", [pack.id, take]);
        left -= take;
        if (left === 0) break;
      }
    }
    await db.query("update usage_periods set used_minutes = used_minutes + $2 where id = $1", [
      period.id,
      fromAllowance + left,
    ]);
  });
}

/** Called when a subscription invoice is paid. Safe to repeat. */
export async function openPeriod(pool: Pool, clientId: string, plan: PlanKey, start: Date, end: Date): Promise<void> {
  // shortcut: a call ending at the very moment this runs can go uncounted, in the client's favour.
  await pool.query(
    `insert into usage_periods (client_id, period_start, period_end, allowance_minutes, used_minutes)
     select $1::uuid, $2::timestamptz, $3::timestamptz, $4::int, coalesce(sum(billable_minutes), 0)
       from calls where client_id = $1 and not is_test and started_at >= $2 and started_at < $3
     on conflict (client_id, period_start) do nothing`,
    [clientId, start, end, PLANS[plan].minutes],
  );
}

/** Record a paid top-up pack. Safe to repeat for the same checkout session. */
export async function addTopup(
  pool: Pool,
  topup: { clientId: string; minutes: 50 | 100; pricePence: number; checkoutSessionId: string },
  rollover: boolean,
  now: Date,
): Promise<void> {
  let expiresAt: Date | null = null;
  if (!rollover) {
    const period = await periodAt(pool, topup.clientId, now);
    // Bought between periods: give it a month rather than letting it expire at once.
    expiresAt = period?.period_end ?? new Date(now.getTime() + 31 * 86_400_000);
  }
  await pool.query(
    `insert into topups (client_id, minutes, price_pence, stripe_checkout_session_id, minutes_remaining, purchased_at, expires_at)
     values ($1, $2, $3, $4, $2, $5, $6)
     on conflict (stripe_checkout_session_id) do nothing`,
    [topup.clientId, topup.minutes, topup.pricePence, topup.checkoutSessionId, now, expiresAt],
  );
}

export type SendEmail = (message: {
  to: string;
  subject: string;
  text: string;
  /** A laid-out version of the same words. */
  html?: string;
  clientId: string;
  /** Grant gets a blind copy unless this is false. */
  copyGrant?: boolean;
}) => Promise<boolean>;

const AT_CAP: Record<CapBehaviour, string> = {
  message_only: "Until you have more minutes, your receptionist will only take the caller's name, number and a short message.",
  transfer:
    "Until you have more minutes, calls in your opening hours are put straight through to you. At other times your receptionist only takes a short message.",
  voicemail_hangup: "Until you have more minutes, callers are told that their call cannot be taken and the call ends.",
};

/** Email the 80% and cap warnings, each at most once a period. */
export async function sendUsageAlerts(
  pool: Pool,
  clientId: string,
  options: {
    at: Date;
    capBehaviour: CapBehaviour;
    send: SendEmail;
    /** Links to buy more minutes, when they are on sale. */
    topupOffer?: (clientId: string, plan: PlanKey) => string | undefined;
  },
): Promise<void> {
  const { period, total, remaining } = await balance(pool, clientId, options.at);
  if (!period || total <= 0) return;
  const atCap = remaining <= 0;
  if (!atCap && total - remaining < total * 0.8) return;

  const column = atCap ? "alert_cap_sent_at" : "alert_80_sent_at";
  // Claim before sending, so two calls ending together send one email.
  const claimed = await pool.query(`update usage_periods set ${column} = $2 where id = $1 and ${column} is null`, [
    period.id,
    options.at,
  ]);
  if (!claimed.rowCount) return;

  let sent = false;
  try {
    const client = await pool.query<{ contact_email: string; notify_emails: string[]; plan: PlanKey }>(
      "select contact_email, notify_emails, plan from clients where id = $1",
      [clientId],
    );
    const row = client.rows[0];
    sent = await options.send({
      clientId,
      to: row.notify_emails.length ? row.notify_emails.join(", ") : row.contact_email,
      subject: atCap ? "Your AI receptionist minutes are used up" : "You have used 80% of your AI receptionist minutes",
      text: [
        `You have used ${total - remaining} of your ${total} minutes. ${Math.max(remaining, 0)} are left.`,
        atCap ? AT_CAP[options.capBehaviour] : "",
        `Your plan minutes renew on ${formatLondonDay(period.period_end)}.`,
        options.topupOffer?.(clientId, row.plan) ?? `If you need more minutes before then, email ${AGENCY.email}.`,
        "Amber, Driving School Solutions",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    // Reaching the cap first makes the 80% warning pointless.
    if (sent && atCap) {
      await pool.query("update usage_periods set alert_80_sent_at = coalesce(alert_80_sent_at, $2) where id = $1", [
        period.id,
        options.at,
      ]);
    }
  } finally {
    // Not sent: release the claim so the next call tries again.
    if (!sent) await pool.query(`update usage_periods set ${column} = null where id = $1`, [period.id]);
  }
}
