import crypto from "node:crypto";
import type express from "express";
import type pg from "pg";
import { londonHour, zonedClock } from "../../london-time.js";
import { receptionistConfig } from "../config.js";
import type { ReceptionistMail, ReceptionistRuntime } from "../runtime.js";
import { escapeHtml } from "../web/html.js";
import { loadCompanionProfile } from "./profile.js";

/** Summaries go out on Mondays from 8am London time. */
export const SUMMARY_HOUR = 8;
const MONDAY = 1;
const OFF_PATH = "/amber/weekly-summary/off";

type Send = (message: ReceptionistMail) => Promise<void>;

/** The instant of 8am London on the given London calendar date. */
function eightAmLondon(isoDate: string): Date {
  const guess = new Date(`${isoDate}T0${SUMMARY_HOUR}:00:00.000Z`);
  return new Date(guess.getTime() - (londonHour(guess) - SUMMARY_HOUR) * 3_600_000);
}

/** The seven days a summary covers, or null when none is due at this moment. */
export function summaryWindow(now: Date): { monday: string; from: Date; to: Date } | null {
  const clock = zonedClock(now, "Europe/London");
  if (clock.weekday !== MONDAY || clock.hour < SUMMARY_HOUR) return null;
  const to = eightAmLondon(clock.isoDate);
  const weekBefore = new Date(to.getTime() - 7 * 24 * 3_600_000);
  return { monday: clock.isoDate, from: eightAmLondon(zonedClock(weekBefore, "Europe/London").isoDate), to };
}

export type WeeklyCounts = {
  calls: number;
  enquiries: number;
  messages: number;
  transfers: number;
  booked: number;
  still_new: number;
};

/** Counts over the same rows the app's Calls list reads. */
export async function weeklyCounts(
  pool: pg.Pool,
  clientId: string,
  window: { from: Date; to: Date },
  now: Date,
): Promise<WeeklyCounts> {
  const result = await pool.query<WeeklyCounts>(
    `select count(*)::int as calls,
            count(*) filter (where outcome = 'enquiry')::int as enquiries,
            count(*) filter (where outcome = 'out_of_hours_message')::int as messages,
            count(*) filter (where outcome = 'transferred')::int as transfers,
            count(*) filter (where outcome = 'enquiry' and lead_label = 'booked')::int as booked,
            count(*) filter (where outcome = 'enquiry' and lead_label = 'new')::int as still_new
     from call_transcripts
     where client_id = $1 and started_at >= $2 and started_at < $3 and expires_at > $4`,
    [clientId, window.from, window.to, now],
  );
  return result.rows[0];
}

function signature(clientId: string): string {
  return crypto
    .createHmac("sha256", receptionistConfig.sessionSecret)
    .update(`weekly-summary-off:${clientId}`)
    .digest("base64url");
}

export function switchOffToken(clientId: string): string {
  return `${clientId}.${signature(clientId)}`;
}

function switchOffUrl(base: string, clientId: string): string {
  return `${base}${OFF_PATH}?t=${encodeURIComponent(switchOffToken(clientId))}`;
}

/** The footer link for a school's address. None if the address could belong to more than one school. */
export async function unsubscribeUrlFor(pool: pg.Pool, email: string): Promise<string | undefined> {
  const base = receptionistConfig.publicBaseUrl;
  if (!base || !receptionistConfig.sessionSecret) return undefined;
  const found = await pool.query<{ id: string }>(
    `select id from clients
     where status <> 'closed'
       and (lower(contact_email) = lower($1) or lower($1) = any (select lower(item) from unnest(notify_emails) item))
     limit 2`,
    [email],
  );
  return found.rows.length === 1 ? switchOffUrl(base, found.rows[0]!.id) : undefined;
}

function clientFromToken(token: unknown): string | null {
  if (typeof token !== "string" || !receptionistConfig.sessionSecret) return null;
  const [clientId, given] = token.split(".");
  if (!clientId || !given || !/^[0-9a-f-]{36}$/i.test(clientId)) return null;
  const expected = Buffer.from(signature(clientId));
  const actual = Buffer.from(given);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected) ? clientId : null;
}

export function renderWeeklySummary(input: {
  schoolName: string;
  receptionistName: string;
  from: Date;
  to: Date;
  counts: WeeklyCounts;
  minutesUsed: number;
  minutesLeft: number;
  switchOffUrl: string;
}): { subject: string; text: string } {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long" });
  const { counts } = input;
  const text = [
    `${input.receptionistName} by Driving School Solutions`,
    input.schoolName,
    "",
    `Your week: 8am ${day.format(input.from)} to 8am ${day.format(input.to)}.`,
    ...(counts.calls === 0 ? ["", "There were no calls this week."] : []),
    "",
    `Calls answered: ${counts.calls}`,
    `Enquiries: ${counts.enquiries}`,
    `Messages: ${counts.messages}`,
    `Transfers: ${counts.transfers}`,
    `Enquiries marked Booked: ${counts.booked}`,
    `Enquiries still New: ${counts.still_new}`,
    "",
    `Minutes used this billing period: ${input.minutesUsed}`,
    `Minutes left: ${input.minutesLeft}`,
    "",
    `Switch off this weekly email: ${input.switchOffUrl}`,
  ].join("\n");
  return { subject: `Your weekly summary: ${counts.calls} ${counts.calls === 1 ? "call" : "calls"}`, text };
}

/**
 * Send this week's summary to each school that has switched it on and not had one.
 * A school is claimed before sending, so a restart or a second run cannot send it twice.
 * A failed send gives the claim back for the next run.
 */
export async function sendDueWeeklySummaries(pool: pg.Pool, now: Date, send: Send): Promise<{ sent: number }> {
  const window = summaryWindow(now);
  const base = receptionistConfig.publicBaseUrl;
  if (!window || !base || !receptionistConfig.sessionSecret) return { sent: 0 };
  const claimed = await pool.query<{ id: string; notify_emails: string[] | null; contact_email: string }>(
    `update clients set weekly_summary_sent_for = $1::date
     where weekly_summary_enabled_at <= $2
       and status in ('active', 'payment_failed', 'cancelling')
       and weekly_summary_sent_for is distinct from $1::date
     returning id, notify_emails, contact_email`,
    [window.monday, window.to],
  );
  let sent = 0;
  for (const client of claimed.rows) {
    try {
      const profile = await loadCompanionProfile(pool, client.id, now);
      if (!profile) continue;
      const email = renderWeeklySummary({
        schoolName: profile.school.name,
        receptionistName: profile.receptionist_name,
        from: window.from,
        to: window.to,
        counts: await weeklyCounts(pool, client.id, window, now),
        minutesUsed: profile.plan.minutes_used,
        minutesLeft: profile.plan.minutes_remaining,
        switchOffUrl: switchOffUrl(base, client.id),
      });
      const to = (client.notify_emails?.length ? client.notify_emails : [client.contact_email]).join(", ");
      await send({ to, subject: email.subject, text: email.text });
      sent += 1;
    } catch (err) {
      console.error("[weekly-summary] send failed", err instanceof Error ? err.name : "error");
      await pool.query("update clients set weekly_summary_sent_for = null where id = $1", [client.id]);
    }
  }
  return { sent };
}

/** Checks every ten minutes. A failure is logged and never reaches anything else. */
export function startWeeklySummaryJob(pool: pg.Pool, send: Send, everyMs = 10 * 60 * 1000): () => void {
  const run = () => {
    void sendDueWeeklySummaries(pool, new Date(), send).catch((err: unknown) => {
      console.error("[weekly-summary] job failed", err instanceof Error ? err.message : "error");
    });
  };
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function page(body: string): string {
  return `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Weekly summary</title></head><body>${body}</body></html>`;
}

/**
 * The link in the email opens a page with one button. Only the button switches the email off,
 * so a mail scanner that follows links changes nothing.
 */
export async function weeklySummaryOff(
  req: express.Request,
  res: express.Response,
  runtime: ReceptionistRuntime,
): Promise<void> {
  const clientId = clientFromToken(req.query.t);
  if (!clientId) {
    res.status(400).type("html").send(page("<p>This link is not valid.</p>"));
    return;
  }
  if (req.method === "POST") {
    await runtime.pool.query("update clients set weekly_summary_enabled_at = null, updated_at = now() where id = $1", [
      clientId,
    ]);
    res.type("html").send(page("<p>The weekly summary email is now off. You can switch it on again in the app.</p>"));
    return;
  }
  const action = `${OFF_PATH}?t=${encodeURIComponent(switchOffToken(clientId))}`;
  res
    .type("html")
    .send(
      page(
        `<p>Stop the weekly summary email?</p><form method="post" action="${escapeHtml(action)}"><button type="submit">Switch it off</button></form>`,
      ),
    );
}
