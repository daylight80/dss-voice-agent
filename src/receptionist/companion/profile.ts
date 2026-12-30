import { appScansLeft, servicesFrom } from "./scan.js";
import type pg from "pg";
import { EFFECTIVE_AVAILABILITY_SQL, EFFECTIVE_AVAILABILITY_UNTIL_SQL } from "../clients/availability.js";
import { parseFacts, type ClientFacts } from "../clients/facts.js";
import { PLANS, overagePence, topupPricePence, type PlanKey } from "../plans.js";
import { isOnTrial } from "../calls/usage.js";
import { clientVoiceId } from "./voices.js";
import { calendarAllowed, loadConnection } from "../calendar/connections.js";

export type CompanionPlanKey = 100 | 200 | 300;

export function publicPlanKey(plan: PlanKey): CompanionPlanKey {
  if (plan === "plan200") return 200;
  if (plan === "plan300") return 300;
  return 100;
}

export async function loadCompanionProfile(pool: pg.Pool, clientId: string, now: Date) {
  const client = await pool.query<{
    id: string;
    status: string;
    plan: PlanKey;
    school_name: string | null;
    contact_name: string | null;
    contact_email: string;
    assistant_name: string | null;
    voice: string;
    voice_id: string;
    availability_override: string;
    availability_until: Date | null;
    push_notifications_enabled: boolean;
    email_notifications_enabled: boolean;
    live_view_enabled: boolean;
    takeover_enabled: boolean;
    callback_nudges_enabled_at: Date | null;
    weekly_summary_enabled_at: Date | null;
    has_password: boolean;
    transfer_number: string | null;
    website_url: string | null;
    gbp_url: string | null;
    dualcontrol_linked: boolean;
    spending_limit_pence: number | null;
    trial_ends_at: Date | null;
    facts: unknown;
    stripe_customer_id: string | null;
  }>(
    `select id, status, plan, school_name, contact_name, contact_email, assistant_name, voice, voice_id,
            ${EFFECTIVE_AVAILABILITY_SQL} as availability_override,
            ${EFFECTIVE_AVAILABILITY_UNTIL_SQL} as availability_until,
            push_notifications_enabled, email_notifications_enabled,
            live_view_enabled, takeover_enabled, callback_nudges_enabled_at, weekly_summary_enabled_at,
            transfer_number, website_url, gbp_url, dualcontrol_linked, spending_limit_pence,
            trial_ends_at, facts, stripe_customer_id,
            password_hash is not null as has_password
     from clients where id = $1`,
    [clientId],
  );
  const row = client.rows[0];
  if (!row) return undefined;

  const parsed = parseFacts(row.facts);
  const facts: Partial<ClientFacts> = parsed.ok ? parsed.facts : isFacts(row.facts) ? row.facts : {};
  const plan = PLANS[row.plan];
  const period = await pool.query<{
    period_end: Date;
    allowance_minutes: number;
    used_minutes: number;
  }>(
    `select period_end, allowance_minutes, used_minutes
     from usage_periods
     where client_id = $1 and period_start <= $2 and period_end > $2
     order by period_start desc
     limit 1`,
    [clientId, now],
  );
  const usage = period.rows[0];
  const topups = await pool.query<{
    id: string;
    minutes: number;
    minutes_remaining: number;
    price_pence: number;
    purchased_at: Date;
    expires_at: Date;
  }>(
    `select id, minutes, minutes_remaining, price_pence, purchased_at, expires_at
     from topups
     where client_id = $1
     order by purchased_at desc`,
    [clientId],
  );
  const activeTopups = topups.rows.filter(
    (item) => new Date(item.expires_at).getTime() > now.getTime() && item.minutes_remaining > 0,
  );
  const topupBalance = activeTopups.reduce((sum, item) => sum + item.minutes_remaining, 0);
  const allowance = usage?.allowance_minutes ?? plan.allowanceMinutes;
  const used = usage?.used_minutes ?? 0;
  const remaining = Math.max(0, allowance - used) + topupBalance;
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const calls = await pool.query<{ outcome: string; n: number }>(
    `select outcome, count(*)::int as n
     from call_transcripts
     where client_id = $1 and started_at >= $2 and expires_at > $3
     group by outcome`,
    [clientId, since, now],
  );
  const breakdown = { enquiry: 0, out_of_hours_message: 0, transferred: 0, other: 0 };
  let total = 0;
  for (const item of calls.rows) {
    total += item.n;
    if (item.outcome in breakdown) breakdown[item.outcome as keyof typeof breakdown] += item.n;
  }

  const number = await pool.query<{ e164: string }>(
    `select e164 from client_numbers
     where client_id = $1 and status = 'active'
     order by created_at desc
     limit 1`,
    [clientId],
  );

  const limitPence = row.spending_limit_pence;
  return {
    school: {
      id: row.id,
      name: row.school_name ?? facts.school_name ?? "",
      contact_name: row.contact_name ?? facts.contact_name ?? "",
      contact_email: row.contact_email,
      status: row.status,
      website_url: row.website_url ?? facts.website_url ?? null,
      gbp_url: row.gbp_url ?? facts.gbp_url ?? null,
      areas: facts.areas ?? [],
      prices: facts.prices ?? [],
      services: servicesFrom(facts.lesson_types),
      short_notice_test_weeks: facts.short_notice_test_weeks ?? null,
      short_notice_test_policy: facts.short_notice_test_policy ?? "allow",
      covered_postcodes: facts.covered_postcodes ?? [],
      out_of_area_policy: facts.out_of_area_policy ?? "take_details",
    },
    has_password: row.has_password,
    receptionist_number: number.rows[0]?.e164 ?? null,
    app_scans_left: await appScansLeft(pool, clientId, now),
    receptionist_name: row.assistant_name ?? facts.assistant_name ?? "Amber",
    voice_id: clientVoiceId(row),
    availability_override: row.availability_override,
    availability_until: row.availability_until ? new Date(row.availability_until).toISOString() : null,
    opening_hours: facts.opening_hours ?? null,
    transfer_number: row.transfer_number ?? facts.transfer_number ?? null,
    calendar: await calendarProfile(pool, clientId, row.dualcontrol_linked),
    dualcontrol: {
      linked: row.dualcontrol_linked,
      status: row.dualcontrol_linked ? "linked" : "not_linked",
      /** Tells the app this server accepts a form key in settings. */
      editable: true,
    },
    notifications: {
      push_notifications_enabled: row.push_notifications_enabled,
      email_notifications_enabled: row.email_notifications_enabled,
      callback_nudges_enabled: row.callback_nudges_enabled_at != null,
      weekly_summary_enabled: row.weekly_summary_enabled_at != null,
    },
    live_calls: {
      live_view_enabled: row.live_view_enabled,
      takeover_enabled: row.takeover_enabled,
    },
    plan: {
      key: publicPlanKey(row.plan),
      monthly_price_gbp: plan.pricePence / 100,
      allowance_minutes: allowance,
      minutes_used: used,
      minutes_remaining: remaining,
      renewal_date: usage?.period_end ? new Date(usage.period_end).toISOString() : null,
      overage_rate_pence: overagePence(row.plan),
      overage_spend_limit_gbp: limitPence == null ? null : limitPence / 100,
      trial: isOnTrial({ trial_ends_at: row.trial_ends_at }, now),
      trial_ends_at: isOnTrial({ trial_ends_at: row.trial_ends_at }, now) && row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : null,
    },
    extra_minutes: {
      balance_minutes: topupBalance,
      pack_50_price_gbp: topupPricePence(row.plan, 50) / 100,
      pack_100_price_gbp: topupPricePence(row.plan, 100) / 100,
      history: topups.rows.map((item) => ({
        id: item.id,
        minutes: item.minutes,
        minutes_remaining: item.minutes_remaining,
        price_gbp: item.price_pence / 100,
        purchased_at: new Date(item.purchased_at).toISOString(),
        expires_at: new Date(item.expires_at).toISOString(),
      })),
    },
    calls_30_days: {
      total,
      enquiry: breakdown.enquiry,
      out_of_hours_message: breakdown.out_of_hours_message,
      transferred: breakdown.transferred,
    },
    stripe_customer_id: row.stripe_customer_id,
    plan_key: row.plan,
  };
}

/** What the app shows on its Calendar card. Never a token. */
async function calendarProfile(pool: pg.Pool, clientId: string, dualcontrolLinked: boolean) {
  const available = await calendarAllowed(pool, clientId);
  const found = available ? await loadConnection(pool, clientId) : undefined;
  return {
    available,
    provider: found?.provider ?? null,
    status: found?.status ?? "not_connected",
    account_label: found?.account_label ?? null,
    calendar_name: found?.calendar_name ?? null,
    dualcontrol_linked: dualcontrolLinked,
    options: found
      ? {
          offer_times: found.offer_times,
          add_provisional_entries: found.add_provisional_entries,
          lesson_minutes: found.lesson_minutes,
          gap_minutes: found.gap_minutes,
          days_ahead: found.days_ahead,
          minimum_notice_hours: found.minimum_notice_hours,
        }
      : null,
  };
}

function isFacts(value: unknown): value is Partial<ClientFacts> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
