import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import type { ReceptionistMail } from "../runtime.js";
import { expireFailedPayments } from "./billing.js";
import type { StripeGateway } from "./gateway.js";
import { extendUnapprovedTrials } from "./golive.js";
import { flushOutbox, queueMail } from "./outbox.js";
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
  await extendUnapprovedTrials(pool, now, gateway, (message) => queueMail(pool, message));
  // Each step's emails are saved in the same transaction that marks it done.
  for (const step of [remindTrials, expireTrials, expireFailedPayments]) {
    await withTransaction(pool, async (db) => {
      for (const notice of await step(db, now)) await queueMail(db, notice);
    });
  }
  await flushOutbox(pool, send);
}
