import type { Hangup } from "../hangup.js";
import type pg from "pg";
import type { JoinOptions } from "../call-session.js";
import type { StripeGateway } from "./stripe/gateway.js";

export type ReceptionistMail = {
  to: string;
  bcc?: string;
  cc?: string;
  replyTo?: string;
  from?: string;
  subject: string;
  text: string;
  html?: string;
};

export type ReceptionistRuntime = {
  enabled: boolean;
  pool: pg.Pool;
  encryptionKey: Buffer;
  connect?: JoinOptions["connect"];
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Pause between telling the caller they are being connected and the transfer. Tests set 0. */
  liveAnnounceDelayMs?: number;
  hangup?: Hangup;
  summarise?: (input: {
    transcript: string;
    details: string;
    outcome: string;
    system?: string;
  }) => Promise<{ summary: string; source: "model" | "fallback" }>;
  /** Absent in tests that do not exercise Checkout. Production sets it when the secret key is present. */
  stripe?: StripeGateway;
  sendMail?: (message: ReceptionistMail) => Promise<void>;
  /** How long /amber/welcome waits for the webhook. Production waits 10 seconds. */
  welcomePoll?: { attempts: number; delayMs: number };
  /** How the website scan reaches the network. Tests pass a fixture fetcher. */
  scan?: import("./scan/job.js").ScanDeps;
  provisioning?: import("./provisioning/run.js").ProvisioningDeps;
};
