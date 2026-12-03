/**
 * Work done before the service takes traffic. Does nothing at all while the
 * receptionist module is switched off, and never stops the DSS line from starting.
 */

import { config } from "../config.js";
import { deliverEmail } from "../notify.js";
import type { SendEmail } from "./calls/usage.js";
import { xaiCalls } from "./calls/session.js";
import { billingConfig, provisioningConfig, receptionistCallConfig, receptionistDbConfig, receptionistEnabled, type Env } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { dryRunTwilio, dryRunXai } from "./provisioning/dry-run.js";
import { createProvisioner } from "./provisioning/run.js";
import { twilioApi } from "./provisioning/twilio.js";
import { xaiPhones } from "./provisioning/xai.js";
import type { ReceptionistDeps } from "./routes.js";
import { stripeApi } from "./stripe/api.js";
import { topupOffer } from "./stripe/billing.js";
import { pauseOverdue } from "./stripe/grace.js";
import { summariseTranscript } from "../call-summary.js";
import { emailDueLeads } from "./leads/save.js";
import { purgeExpired, releaseDue, reportUnusualUse } from "./admin/jobs.js";

/** Grant gets a blind copy of client emails unless told otherwise. */
const sendEmail: SendEmail = async ({ to, subject, text, html, clientId, copyGrant }) => {
  const record = { type: "client_email", clientId };
  const bcc = copyGrant === false ? undefined : config.notifyToEmail;
  const sent = await deliverEmail({ to, bcc, subject, text, html, record, logContext: record });
  return sent.emailed;
};

/** Tell Grant by email that the service is up without client receptionists. */
const alertStartFailed = async (reason: string) => {
  const record = { type: "receptionist_start_failed" };
  await deliverEmail({
    subject: "Amber: client receptionists did NOT start",
    text: `The DSS line, chat and website widgets are running, but client schools' numbers and sign-up are off.

Reason: ${reason}

Fix the setting in Render, then redeploy.`,
    record,
    logContext: record,
  });
};

/**
 * A Render disk means the old instance has already stopped, so exiting here would
 * leave the DSS line down. Carry on without the module instead.
 */
export async function startReceptionistOrCarryOn(
  start: () => Promise<ReceptionistDeps | undefined> = () => startReceptionist(),
  alert: (reason: string) => Promise<unknown> = alertStartFailed,
  timeoutMs = 60_000,
): Promise<ReceptionistDeps | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`start-up took longer than ${timeoutMs / 1000} seconds`)), timeoutMs);
  });
  try {
    return await Promise.race([start(), timeout]);
  } catch (err) {
    const reason = (err as Error).message;
    console.error("[receptionist] could not start, carrying on without it:", reason);
    // Not awaited: a slow email must not delay the phone line.
    void alert(reason).catch((e: unknown) => console.error("[receptionist] could not email the alert", (e as Error).message));
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function startReceptionist(env: Env = process.env): Promise<ReceptionistDeps | undefined> {
  if (!receptionistEnabled(env)) return undefined;
  const { databaseUrl, encryptionKey } = receptionistDbConfig(env);
  const calls = receptionistCallConfig(env);
  const billing = billingConfig(env);
  const provisioning = provisioningConfig(env);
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

    const twilio = provisioning.twilio ? twilioApi(provisioning.twilio) : dryRunTwilio(pool);
    const xaiNumbers = provisioning.dryRun ? dryRunXai : xaiPhones(config.xaiApiKey);
    const protectedNumbers = [config.dssPhoneNumber, "+442081941993"];
    const provisioner = createProvisioner({
      pool,
      twilio,
      xai: xaiNumbers,
      config: provisioning,
      encryptionKey,
      publicBaseUrl: billing.publicBaseUrl,
      protectedNumbers,
      sendEmail,
      notifyEmail: billing.notifyEmail,
      approvalEmail: billing.approvalEmail,
      approvalSecret: billing.signingSecret,
      now,
    });
    console.log(`[receptionist] number set-up is ${provisioning.dryRun ? "a DRY RUN" : "LIVE: numbers will be bought"}`);
    const resume = () =>
      provisioner.sweep().catch((err: unknown) =>
        console.error("[receptionist] could not resume number set-up", (err as Error).message),
      );
    void resume();
    setInterval(resume, 15 * 60_000).unref();

    const dualControlBase = env.DUALCONTROL_API_BASE?.trim() || config.adiDualControlApiBase;
    const retryLeads = () =>
      emailDueLeads({ pool, sendEmail, encryptionKey, now }).catch((err: unknown) =>
        console.error("[receptionist] could not retry enquiry emails", (err as Error).message),
      );
    void retryLeads();
    setInterval(retryLeads, 60_000).unref();

    const release = {
      twilio, xai: xaiNumbers, dryRun: provisioning.dryRun, protectedNumbers, numberType: provisioning.numberType,
    };
    const daily = async () => {
      const deps = { ...release, pool, sendEmail, notifyEmail: billing.notifyEmail, now };
      const jobs = [
        async () => console.log("[receptionist] purged", await purgeExpired(pool, now())),
        () => releaseDue(deps),
        () => reportUnusualUse(deps),
      ];
      for (const job of jobs) {
        await job().catch((err: unknown) => console.error("[receptionist] daily job failed", (err as Error).message));
      }
    };
    void daily();
    setInterval(daily, 86_400_000).unref();

    return {
      pool,
      encryptionKey,
      admin: { provision: provisioner.provision, release },
      calls,
      xai: xaiCalls(config.xaiApiKey),
      sendEmail,
      onSubmitted: (clientId) => void provisioner.provision(clientId),
      onTestCallEnd: (clientId) => void provisioner.provision(clientId),
      dualControlBase,
      summarise: summariseTranscript,
      topupOffer: (clientId, plan) => topupOffer(billing, clientId, plan, now()),
      billing: { pool, stripe: stripeApi(billing.secretKey, billing.webhookSecret), sendEmail, billing, now },
    };
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }
}
