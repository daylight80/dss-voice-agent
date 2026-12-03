/**
 * Work that must finish before the service takes traffic. Does nothing at all
 * while the receptionist module is switched off.
 */

import { config } from "../config.js";
import { deliverEmail } from "../notify.js";
import type { SendEmail } from "./calls/usage.js";
import { xaiCalls } from "./calls/session.js";
import { billingConfig, receptionistCallConfig, receptionistDbConfig, receptionistEnabled, type Env } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import type { ReceptionistDeps } from "./routes.js";
import { stripeApi } from "./stripe/api.js";
import { topupOffer } from "./stripe/billing.js";
import { pauseOverdue } from "./stripe/grace.js";

/** Grant gets a blind copy of client emails unless told otherwise. */
const sendEmail: SendEmail = async ({ to, subject, text, clientId, copyGrant }) => {
  const record = { type: "client_email", clientId };
  const bcc = copyGrant === false ? undefined : config.notifyToEmail;
  const sent = await deliverEmail({ to, bcc, subject, text, record, logContext: record });
  return sent.emailed;
};

export async function startReceptionist(env: Env = process.env): Promise<ReceptionistDeps | undefined> {
  if (!receptionistEnabled(env)) return undefined;
  const { databaseUrl, encryptionKey } = receptionistDbConfig(env);
  const calls = receptionistCallConfig(env);
  const billing = billingConfig(env);
  const pool = createPool(databaseUrl);
  try {
    const ran = await migrate(pool);
    console.log(`[receptionist] database ready, ${ran.length} migration(s) applied`);
    const now = () => new Date();
    const sweep = () =>
      pauseOverdue(pool, billing.paymentGraceDays, now()).catch((err: unknown) =>
        console.error("[receptionist] could not pause overdue clients", (err as Error).message),
      );
    void sweep();
    setInterval(sweep, 3_600_000).unref();

    return {
      pool,
      encryptionKey,
      calls,
      xai: xaiCalls(config.xaiApiKey),
      sendEmail,
      topupOffer: (clientId, plan) => topupOffer(billing, clientId, plan, now()),
      billing: { pool, stripe: stripeApi(billing.secretKey, billing.webhookSecret), sendEmail, billing, now },
    };
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }
}
