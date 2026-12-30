import { holdNumber, releaseNumber } from "./billing.js";
import pg from "pg";
import { SUPPORT_EMAIL } from "../email-design.js";
import { receptionistConfig } from "../config.js";
import { applyTransition, canTransition, type ClientStatus } from "../clients/state.js";
import type { ReceptionistMail } from "../runtime.js";
import { withTransaction } from "../db/pool.js";

export const TRIAL_RULE =
  "A school can have one free trial, and can request another once two years have passed since its previous account closed.";

/** An expired record no longer counts, even before the daily purge removes it. */
const LIVE = "not trial_record_expired(client_id, retention_from, $2)";

export type TrialIdentity = {
  email: string;
  schoolKey: string | null;
  websiteDomain: string | null;
};

/** Email, website domain, or school name plus postcode area. Any one blocks a second trial. */
export function trialIdentity(input: {
  email: string;
  name?: string | null;
  postcode?: string | null;
  website?: string | null;
}): TrialIdentity {
  return {
    email: input.email.trim().toLowerCase(),
    schoolKey: schoolKey(input.name, input.postcode),
    websiteDomain: websiteDomain(input.website),
  };
}

export async function findTrialBlock(
  db: pg.Pool | pg.PoolClient,
  identity: TrialIdentity,
  now = new Date(),
): Promise<"email" | "school" | "website" | undefined> {
  const email = await db.query(`select 1 from trial_history where email = $1 and ${LIVE}`, [identity.email, now]);
  if ((email.rowCount ?? 0) > 0) return "email";
  if (identity.schoolKey) {
    const school = await db.query(`select 1 from trial_history where school_key = $1 and ${LIVE}`, [identity.schoolKey, now]);
    if ((school.rowCount ?? 0) > 0) return "school";
  }
  if (identity.websiteDomain) {
    const site = await db.query(`select 1 from trial_history where website_domain = $1 and ${LIVE}`, [identity.websiteDomain, now]);
    if ((site.rowCount ?? 0) > 0) return "website";
  }
  return undefined;
}

export async function recordTrial(
  db: pg.Pool | pg.PoolClient,
  identity: TrialIdentity,
  clientId: string,
  now = new Date(),
): Promise<void> {
  await dropExpiredTrials(db, [identity.email, identity.schoolKey, identity.websiteDomain, null], now);
  await db.query(
    `insert into trial_history (email, school_key, website_domain, client_id) values ($1, $2, $3, $4)`,
    [identity.email, identity.schoolKey, identity.websiteDomain, clientId],
  );
}

/** Clears expired records that would collide with a new one on the unique indexes. */
async function dropExpiredTrials(db: pg.Pool | pg.PoolClient, keys: (string | null)[], now: Date): Promise<void> {
  await db.query(
    `delete from trial_history
     where (email = $1 or school_key = $2 or website_domain = $3 or contact_mobile = $4)
       and trial_record_expired(client_id, retention_from, $5)`,
    [...keys, now],
  );
}

/** UK mobile as digits with a leading 0, so +44 and 0044 forms match. Undefined if it is too short to use. */
export function normaliseMobile(value: string | null | undefined): string | undefined {
  let digits = (value ?? "").replace(/\D/g, "");
  if (digits.startsWith("0044")) digits = digits.slice(4);
  else if (digits.startsWith("44")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length < 9 || digits.length > 11) return undefined;
  return `0${digits}`;
}

/**
 * At onboarding submit: another school's trial with the same website or mobile blocks this one.
 * Otherwise the website domain and mobile are recorded on this client's trial_history row.
 */
export async function checkOnboardingTrial(
  db: pg.Pool | pg.PoolClient,
  clientId: string,
  input: { website?: string | null; mobile?: string | null; name?: string | null; postcode?: string | null },
  now = new Date(),
): Promise<"website" | "mobile" | "school" | undefined> {
  if (db instanceof pg.Pool) return withTransaction(db, (client) => checkOnboardingTrial(client, clientId, input, now));
  const domain = websiteDomain(input.website);
  const mobile = normaliseMobile(input.mobile);
  const key = schoolKey(input.name, input.postcode);
  await dropExpiredTrials(db, [null, key, domain ?? null, mobile ?? null], now);
  if (key) {
    const other = await db.query("select 1 from trial_history where school_key = $1 and client_id is distinct from $2", [key, clientId]);
    if ((other.rowCount ?? 0) > 0) return "school";
  }
  if (domain) {
    const other = await db.query("select 1 from trial_history where website_domain = $1 and client_id is distinct from $2", [domain, clientId]);
    if ((other.rowCount ?? 0) > 0) return "website";
  }
  if (mobile) {
    const other = await db.query("select 1 from trial_history where contact_mobile = $1 and client_id is distinct from $2", [mobile, clientId]);
    if ((other.rowCount ?? 0) > 0) return "mobile";
  }
  await db.query(
    `update trial_history
     set website_domain = coalesce(website_domain, $2), contact_mobile = coalesce(contact_mobile, $3),
         school_key = coalesce(school_key, $4)
     where client_id = $1`,
    [clientId, domain ?? null, mobile ?? null, key],
  );
  return undefined;
}

/** A full UK postcode in its usual form, or undefined. Outward areas alone are not accepted here. */
export function normaliseFullPostcode(value: string | null | undefined): string | undefined {
  const compact = (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const match = compact.match(/^([A-Z]{1,2}\d[A-Z\d]?)(\d[A-Z]{2})$/);
  return match ? `${match[1]} ${match[2]}` : undefined;
}

export function cardLink(): string {
  const base = receptionistConfig.publicBaseUrl;
  return base ? `${base}/amber/checkout?plan=entry` : "";
}

/** First time a trial ends with no card: stop answering, hold the number, and say so once. */
export async function lapseTrial(
  db: pg.PoolClient,
  clientId: string,
  now: Date,
): Promise<ReceptionistMail[]> {
  const found = await db.query<{
    status: ClientStatus;
    trial_lapsed_at: Date | null;
    contact_email: string;
    school_name: string | null;
    subscription_status: string | null;
  }>(
    `select status, trial_lapsed_at, contact_email, school_name, subscription_status
     from clients where id = $1 for update`,
    [clientId],
  );
  const row = found.rows[0];
  if (!row || row.trial_lapsed_at || row.subscription_status === "active") return [];
  const until = addDays(now, receptionistConfig.trialNumberHoldDays);
  await db.query(
    `update clients
     set trial_lapsed_at = $2, number_hold_until = $3, number_hold_reason = 'trial',
         subscription_status = 'paused', updated_at = now()
     where id = $1`,
    [clientId, now, until],
  );
  await holdNumber(db, clientId, until);
  if (canTransition(row.status, "paused")) {
    await applyTransition(db, { clientId, to: "paused", actor: "system", meta: { reason: "trial_ended" } });
  }
  const school = row.school_name || "your school";
  const link = cardLink();
  const grant = receptionistConfig.adminEmail || receptionistConfig.adminApprovalEmail;
  const notices: ReceptionistMail[] = [
    {
      to: row.contact_email,
      subject: `Your AI Call Assist free trial has ended`,
      text: [
        `The free trial for ${school} has ended, so AI Call Assist has stopped answering.`,
        link
          ? `Add a card to keep the same number:\n\n${link}`
          : "Reply to this email and we will send a link to add a card.",
        `The number is held for ${trialHoldLabel()}.`,
      ].join("\n\n"),
    },
  ];
  if (grant) {
    notices.push({
      to: grant,
      subject: `AI Call Assist trial ended: ${school}`,
      text: `The free trial for ${school} ended without a card. The number is held for ${trialHoldLabel()}.\n\nClient: ${clientId}`,
    });
  }
  return notices;
}

/** A card on the same subscription, or a paid Checkout for the same school, clears the hold. */
export async function clearTrialHold(db: pg.PoolClient, clientId: string): Promise<void> {
  const found = await db.query<{ status: ClientStatus; number_hold_reason: string | null }>(
    "select status, number_hold_reason from clients where id = $1 for update",
    [clientId],
  );
  const row = found.rows[0];
  if (!row) return;
  await db.query(
    `update clients
     set trial_ends_at = null, trial_lapsed_at = null, subscription_status = 'active',
         number_hold_until = case when number_hold_reason = 'trial' then null else number_hold_until end,
         number_hold_reason = case when number_hold_reason = 'trial' then null else number_hold_reason end,
         updated_at = now()
     where id = $1`,
    [clientId],
  );
  await db.query(
    `update number_pool set state = 'assigned', held_until = null
     where state = 'held' and last_client_id = $1`,
    [clientId],
  );
  if (row.status === "paused" || row.status === "payment_failed") {
    if (canTransition(row.status, "active")) {
      await applyTransition(db, { clientId, to: "active", actor: "system", meta: { reason: "card_added" } });
    }
  }
}

export async function remindTrials(db: pg.Pool | pg.PoolClient, now: Date): Promise<ReceptionistMail[]> {
  const soon = addDays(now, 2);
  const rows = await db.query<{ id: string; contact_email: string; school_name: string | null; trial_ends_at: Date }>(
    `select id, contact_email, school_name, trial_ends_at from clients
     where trial_ends_at > $1 and trial_ends_at <= $2 and trial_lapsed_at is null
       and trial_card_required = false
       and coalesce(subscription_status, 'trialing') <> 'active'
       and not exists (
         select 1 from audit_log a where a.client_id = clients.id and a.action = 'trial_reminder'
       )`,
    [now, soon],
  );
  const notices: ReceptionistMail[] = [];
  for (const row of rows.rows) {
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'trial_reminder', $1, '{}'::jsonb)`,
      [row.id],
    );
    const link = cardLink();
    notices.push({
      to: row.contact_email,
      subject: `Your AI Call Assist free trial ends soon`,
      text: noCardTrialReminderText(row.school_name || "your school", formatTrialDate(row.trial_ends_at), link),
    });
  }
  return notices;
}

/** Missed webhook, then the trial number hold. Idempotent. */
export async function expireTrials(db: pg.PoolClient, now: Date): Promise<ReceptionistMail[]> {
  const due = await db.query<{ id: string }>(
    `select id from clients
     where trial_ends_at <= $1 and trial_lapsed_at is null and status <> 'closed'
       and trial_card_required = false
       and coalesce(subscription_status, '') <> 'active'
     for update`,
    [now],
  );
  const notices: ReceptionistMail[] = [];
  for (const row of due.rows) notices.push(...(await lapseTrial(db, row.id, now)));

  const finished = await db.query<{
    id: string;
    contact_email: string;
    school_name: string | null;
    status: ClientStatus;
  }>(
    `select id, contact_email, school_name, status from clients
     where number_hold_reason = 'trial' and number_hold_until <= $1 and status <> 'closed'
       and coalesce(subscription_status, '') <> 'active'
     for update`,
    [now],
  );
  for (const row of finished.rows) {
    if (!canTransition(row.status, "closed")) continue;
    await applyTransition(db, { clientId: row.id, to: "closed", actor: "system", meta: { reason: "trial_hold_ended" } });
    await releaseNumber(db, row.id, now);
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system', 'trial_number_returned', $1, '{}'::jsonb)`,
      [row.id],
    );
    notices.push({
      to: row.contact_email,
      subject: `AI Call Assist number returned`,
      text: `The number for ${row.school_name || "your school"} has been returned to the pool. AI Call Assist is no longer answering it.`,
    });
  }
  return notices;
}

function schoolKey(name: string | null | undefined, postcode: string | null | undefined): string | null {
  const cleaned = (name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  const area = postcodeArea(postcode);
  if (!cleaned || !area) return null;
  return `school:${cleaned}|${area}`;
}

function postcodeArea(postcode: string | null | undefined): string | null {
  const compact = (postcode ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const match = compact.match(/^([A-Z]{1,2}\d[A-Z\d]?)(\d[A-Z]{2})$/);
  return match?.[1] ?? null;
}

export function websiteDomain(website: string | null | undefined): string | null {
  const raw = website?.trim();
  if (!raw) return null;
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const host = new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
    return host && host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

/** Reminder for a no-card trial: keep the current number by adding a card, or ask for a local number. */
export function noCardTrialReminderText(school: string, endsOn: string, link: string): string {
  return [
    `The free trial for ${school} ends on ${endsOn}.`,
    link
      ? `To keep your existing number, add a card here:\n\n${link}`
      : "To keep your existing number, reply to this email if you want to add a card.",
    preferLocalNumberText(),
  ].join("\n\n");
}

/** Shared line for trial reminders when a school would rather have a local or non-geographic number. */
export function preferLocalNumberText(): string {
  return `If you would prefer a local or non-geographic number instead, please contact us at ${SUPPORT_EMAIL}.`;
}

function formatTrialDate(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(date);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/** Default hold is one day, which the emails describe as 24 hours. */
export function trialHoldLabel(): string {
  const days = receptionistConfig.trialNumberHoldDays;
  if (days === 1) return "24 hours";
  if (days === 0) return "no extra time";
  return `${days} days`;
}
