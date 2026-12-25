import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import type { ReceptionistMail } from "../runtime.js";
import { expireFailedPayments } from "./billing.js";
import type { StripeGateway } from "./gateway.js";
import { extendUnapprovedTrials } from "./golive.js";
import { defaultStripeMail, replayDeferredStripeEvents } from "./handle.js";
import { expireTrials, remindTrials } from "./trial.js";

/**
 * Daily, and once at start. Safe to run twice: reminders, the trial lapse and
 * the hold each record that they have already happened.
 */
export async function runBillingMaintenance(
  pool: pg.Pool,
  now = new Date(),
  send: (message: ReceptionistMail) => Promise<void> = defaultStripeMail,
  gateway?: StripeGateway,
): Promise<void> {
  await replayDeferredStripeEvents(pool, { sendMail: send, now: () => now, gateway });
  await extendUnapprovedTrials(pool, now, gateway, send);
  const reminders = await remindTrials(pool, now);
  for (const notice of reminders) await send(notice);
  const notices = await withTransaction(pool, (db) => expireTrials(db, now));
  for (const notice of notices) await send(notice);
  const payments = await withTransaction(pool, (db) => expireFailedPayments(db, now));
  for (const notice of payments) await send(notice);
}
