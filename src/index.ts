import { logVoiceReasoning } from "./voice-reasoning.js";
import express from "express";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config, emailTransportLabel } from "./config.js";
import { copyLegacyBusinessData } from "./data-layout.js";
import { verifyIncomingBusinessWebhook } from "./webhook-verify.js";
import { endCallsForShutdown, joinCall } from "./call-session.js";
import { callerNumberFrom } from "./caller-number.js";
import { hasEmailConfigured } from "./notify.js";
import { startPersonalDataRetention } from "./retention.js";
import { createAdiRouter } from "./adi-routes.js";
import { createMirraRouter, type MirraRuntime } from "./mirra-routes.js";
import { startBankHolidayRefresh } from "./bank-holidays.js";
import { createReceptionistRouter } from "./receptionist/routes.js";
import { assertReceptionistReady, receptionistConfig } from "./receptionist/config.js";
import { createPool } from "./receptionist/db/pool.js";
import { runStartupMigrations } from "./receptionist/db/migrate.js";
import { sendTopupExpiryReminders } from "./receptionist/calls/usage.js";
import { createLiveStripeGateway } from "./receptionist/stripe/gateway.js";
import { runBillingMaintenance } from "./receptionist/stripe/maintenance.js";
import { resumeProvisioning } from "./receptionist/provisioning/resume.js";
import { defaultStripeMail } from "./receptionist/stripe/handle.js";
import { flushOutbox, queueMail } from "./receptionist/stripe/outbox.js";
import { canChargeOverage, chargeOverage } from "./receptionist/stripe/overage.js";
import { startRetentionJob } from "./receptionist/admin/retention.js";
import { providerFor } from "./receptionist/calendar/connections.js";
import { copyFormulaJonCall } from "./receptionist/companion/formula-jon-copy.js";
import { startNudgeJob } from "./receptionist/companion/nudges.js";
import { startWeeklySummaryJob, unsubscribeUrlFor } from "./receptionist/companion/weekly-summary.js";
import { setUnsubscribeLookup } from "./receptionist/email-design.js";
import type { ReceptionistRuntime } from "./receptionist/runtime.js";

export type AppOptions = {
  /** Test hook. Production uses the xAI client and the process-wide limits. */
  mirra?: MirraRuntime;
  /** Test hook for ADI. Production uses the xAI client and ADI's own store. */
  adi?: MirraRuntime;
  /** Per-school receptionist. Omitted, the new routes stay closed. */
  receptionist?: ReceptionistRuntime;
};

export function createApp(options?: AppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Render terminates TLS and sets X-Forwarded-For. One hop keeps Mirra's rate limit on the visitor.
  app.set("trust proxy", 1);

  // Raw body required for Standard Webhooks signature verification.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // Public, so it says only that the service is up. Settings and numbers are not for strangers.
  app.get("/health", (_req, res) => {
    res.status(200).json({ ok: true, service: "dss-voice-agent" });
  });

  app.post("/webhooks/xai/incoming", async (req, res) => {
    const rawBody =
      (req as express.Request & { rawBody?: Buffer }).rawBody ??
      Buffer.from(JSON.stringify(req.body ?? {}));

    let event: {
      type?: string;
      data?: {
        call_id?: string;
        sip_headers?: Array<{ name: string; value: string }>;
      };
    };

    try {
      event = verifyIncomingBusinessWebhook(
        rawBody,
        req.headers as Record<string, string | string[] | undefined>,
        {
          dssSecret: config.dssWebhookSecret(),
          formulaJonSecret: config.formulaJonWebhookSecret,
          isFormulaJonEvent: (verified) => {
            const dialled = callerNumberFrom(sipHeader(verified, "to"));
            const formulaJon = config.formulaJonTwilioNumber;
            return Boolean(dialled && formulaJon && dialled === formulaJon);
          },
        },
      ) as typeof event;
    } catch (err) {
      console.error("[webhook] signature verification failed", err);
      res.status(401).json({ error: "invalid signature" });
      return;
    }

    if (event?.type !== "realtime.call.incoming") {
      console.log("[webhook] ignoring event type", event?.type);
      res.status(200).json({ ignored: true, type: event?.type });
      return;
    }

    const callId = event.data?.call_id;
    if (!callId) {
      res.status(400).json({ error: "missing data.call_id" });
      return;
    }

    const from = event.data?.sip_headers?.find((h) => h.name.toLowerCase() === "from")?.value;
    const to = event.data?.sip_headers?.find((h) => h.name.toLowerCase() === "to")?.value;

    console.log("[webhook] incoming call", {
      callId,
      callerNumber: callerNumberFrom(from) ? "present" : "absent",
    });

    // Acknowledge quickly; join the realtime socket asynchronously.
    res.status(200).json({ ok: true, call_id: callId });

    setImmediate(() => {
      try {
        const appAccount = options?.receptionist;
        joinCall(
          { callId, from, to },
          appAccount?.enabled
            ? { afterFormulaJonCall: (call) => copyFormulaJonCall(appAccount.pool, call) }
            : undefined,
        );
      } catch (err) {
        console.error("[webhook] failed to join call", err);
      }
    });
  });

  app.use("/mirra", createMirraRouter(options?.mirra));
  app.use("/adi", createAdiRouter(options?.adi));
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));
  app.use(createReceptionistRouter(options?.receptionist));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("[http] unhandled error", err);
    res.status(500).json({ error: "internal error" });
  });

  return app;
}

function sipHeader(event: unknown, name: string): string | undefined {
  const data = (event as { data?: { sip_headers?: Array<{ name?: string; value?: string }> } } | null)?.data;
  const headers = data?.sip_headers;
  if (!Array.isArray(headers)) return undefined;
  const found = headers.find((header) => header?.name?.toLowerCase() === name);
  return typeof found?.value === "string" ? found.value : undefined;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  void start();
}

async function start(): Promise<void> {
  await copyLegacyBusinessData(config.dataDir).catch((err: unknown) => {
    console.error("[data] could not copy legacy files into business folders", err);
  });

  let receptionist: ReceptionistRuntime | undefined;
  if (receptionistConfig.enabled) {
    try {
      assertReceptionistReady();
    } catch (err) {
      console.error("[startup]", err instanceof Error ? err.message : "configuration error");
      process.exit(1);
    }
    const pool = createPool(receptionistConfig.databaseUrl);
    const migrated = await runStartupMigrations(pool);
    if (!migrated) return;
    receptionist = {
      enabled: true,
      pool,
      encryptionKey: receptionistConfig.encryptionKey(),
      sendMail: defaultStripeMail,
      ...(receptionistConfig.stripeSecretKey
        ? { stripe: createLiveStripeGateway(receptionistConfig.stripeSecretKey) }
        : {}),
    };
    const remind = () => {
      void sendTopupExpiryReminders(pool, new Date(), (message) => queueMail(pool, message)).catch((err: unknown) => {
        console.error("[usage] top-up reminder failed", err instanceof Error ? err.message : "error");
      });
    };
    remind();
    const reminder = setInterval(remind, 24 * 60 * 60 * 1000);
    reminder.unref?.();
    const maintain = () => {
      void runBillingMaintenance(pool, new Date(), defaultStripeMail, receptionist?.stripe).catch((err: unknown) => {
        console.error("[billing] daily check failed", err instanceof Error ? err.message : "error");
      });
    };
    maintain();
    const billing = setInterval(maintain, 24 * 60 * 60 * 1000);
    billing.unref?.();
    // Retries billing emails that failed to send.
    const outbox = setInterval(() => {
      void flushOutbox(pool, defaultStripeMail).catch((err: unknown) => {
        console.error("[outbox] flush failed", err instanceof Error ? err.message : "error");
      });
    }, 5 * 60 * 1000);
    outbox.unref?.();
    startRetentionJob(pool);
    if (receptionistConfig.calendarEnabled && !providerFor("google")) {
      console.warn("[calendar] CALENDAR_CONNECTIONS_ENABLED is on but the Google settings are missing");
    }
    startNudgeJob(pool);
    setUnsubscribeLookup((to) => unsubscribeUrlFor(pool, to));
    startWeeklySummaryJob(pool, defaultStripeMail);
    if (!receptionistConfig.provisioningDryRun) {
      const { encryptionKey } = receptionist;
      const resume = () => {
        void resumeProvisioning(pool, { encryptionKey, sendMail: defaultStripeMail }).catch((err: unknown) => {
          console.error("[provisioning] resume failed", err instanceof Error ? err.message : "error");
        });
      };
      resume();
      setInterval(resume, 60_000).unref?.();
    }
    const { stripe } = receptionist;
    if (canChargeOverage(stripe)) {
      const sweep = () => {
        void chargeOverage(pool, stripe).catch((err: unknown) => {
          console.error("[overage] sweep failed", err instanceof Error ? err.message : "error");
        });
      };
      sweep();
      setInterval(sweep, 60 * 60 * 1000).unref?.();
    }
  }

  void startBankHolidayRefresh({
    cacheFile: path.join(config.dataDir, "bank-holidays.json"),
  });
  const app = createApp({ receptionist });
  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `Amber voice agent listening on 0.0.0.0:${config.port} (DSS ${config.dssPhoneNumber}, voice=${config.voice})`,
    );
    const formulaJonNumber = config.formulaJonTwilioNumber;
    console.log(
      formulaJonNumber
        ? `Formula Jon voice receptionist is on ${formulaJonNumber} (${config.formulaJonAgentName})`
        : "Formula Jon voice receptionist is waiting for FORMULA_JON_TWILIO_NUMBER.",
    );
    logVoiceReasoning();
    console.log("Mirra website chat is available at /mirra/widget.js and POST /mirra/chat");
    console.log("ADI website chat is available at /adi/widget.js, POST /adi/chat, and GET /adi/preview");
    console.log(`[notify] Email transport: ${emailTransportLabel()}`);
    if (!hasEmailConfigured()) {
      console.warn(
        "Email not configured — leads will be written to DATA_DIR only. Set RESEND_API_KEY, EMAIL_WEBHOOK_URL or SMTP_* + NOTIFY_TO_EMAIL.",
      );
    }
    if (!config.dssLeadsReadToken) {
      console.warn("LEADS_READ_TOKEN is not set — GET /mirra/leads stays closed.");
    } else if (!config.formulaJonLeadsReadToken) {
      console.warn("FORMULA_JON_LEADS_READ_TOKEN is not set — GET /adi/leads stays closed.");
    }
    startPersonalDataRetention();
  });
  // Render allows 30 seconds after SIGTERM. Calls still running after 10 are ended and saved.
  process.once("SIGTERM", () => {
    server.close();
    void endCallsForShutdown().then(() => process.exit(0));
  });
}
