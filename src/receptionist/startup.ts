/**
 * Work that must finish before the service takes traffic. Does nothing at all
 * while the receptionist module is switched off.
 */

import { config } from "../config.js";
import { deliverEmail } from "../notify.js";
import type { SendEmail } from "./calls/usage.js";
import { xaiCalls } from "./calls/session.js";
import { receptionistCallConfig, receptionistDbConfig, receptionistEnabled, type Env } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import type { ReceptionistDeps } from "./routes.js";

/** Grant gets a blind copy of each client alert. */
const sendEmail: SendEmail = async ({ to, subject, text, clientId }) => {
  const record = { type: "usage_alert", clientId };
  const sent = await deliverEmail({ to, bcc: config.notifyToEmail, subject, text, record, logContext: record });
  return sent.emailed;
};

export async function startReceptionist(env: Env = process.env): Promise<ReceptionistDeps | undefined> {
  if (!receptionistEnabled(env)) return undefined;
  const { databaseUrl, encryptionKey } = receptionistDbConfig(env);
  const calls = receptionistCallConfig(env);
  const pool = createPool(databaseUrl);
  try {
    const ran = await migrate(pool);
    console.log(`[receptionist] database ready, ${ran.length} migration(s) applied`);
    return { pool, encryptionKey, calls, xai: xaiCalls(config.xaiApiKey), sendEmail };
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }
}
