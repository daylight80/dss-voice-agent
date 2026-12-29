import path from "node:path";
import { callerNumberFrom } from "./caller-number.js";

function required(name: string, optional = false): string {
  const value = process.env[name]?.trim() ?? "";
  if (!value && !optional) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const config = {
  port: Number(process.env.PORT ?? 10000),
  xaiApiKey: () => required("XAI_API_KEY"),
  xaiWebhookSecret: () => required("XAI_WEBHOOK_SECRET"),
  /**
   * Signing secret for Driving School Solutions calls.
   * DSS_XAI_WEBHOOK_SECRET overrides XAI_WEBHOOK_SECRET when it is set.
   */
  dssWebhookSecret(): string {
    const specific = process.env.DSS_XAI_WEBHOOK_SECRET?.trim() || "";
    if (specific) return specific;
    return required("XAI_WEBHOOK_SECRET");
  },
  voice: process.env.XAI_VOICE?.trim() || "eve",
  dssPhoneNumber: process.env.DSS_PHONE_NUMBER?.trim() || "+442081941993",
  grantTransferNumber: () => required("GRANT_TRANSFER_NUMBER"),
  get notifyToEmail(): string {
    return process.env.NOTIFY_TO_EMAIL?.trim() || "";
  },
  get notifyFromEmail(): string {
    return (
      process.env.NOTIFY_FROM_EMAIL?.trim() ||
      "amber@drivingschoolsolutions.co.uk"
    );
  },
  get emailWebhookUrl(): string {
    return process.env.EMAIL_WEBHOOK_URL?.trim() || "";
  },
  get smtp() {
    return {
      host: process.env.SMTP_HOST?.trim() || "",
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === "true",
      user: process.env.SMTP_USER?.trim() || "",
      pass: process.env.SMTP_PASS?.trim() || "",
    };
  },
  publicBaseUrl: process.env.PUBLIC_BASE_URL?.trim() || "",
  get dataDir(): string {
    return path.resolve(process.env.DATA_DIR?.trim() || "./data");
  },
  /**
   * How long personal data on disk is kept. Unset, blank, or invalid values
   * (not a finite number, or negative) use 30 days. Zero is allowed.
   */
  get dataRetentionDays(): number {
    return parseRetentionDays(process.env.DATA_RETENTION_DAYS);
  },
  /** DSS files under DATA_DIR/dss. Unset uses DATA_RETENTION_DAYS. */
  get dssDataRetentionDays(): number {
    return retentionFrom(process.env.DSS_DATA_RETENTION_DAYS, process.env.DATA_RETENTION_DAYS);
  },
  /** Formula Jon files under DATA_DIR/formula-jon. Unset uses DATA_RETENTION_DAYS. */
  get formulaJonDataRetentionDays(): number {
    return retentionFrom(process.env.FORMULA_JON_DATA_RETENTION_DAYS, process.env.DATA_RETENTION_DAYS);
  },
  logLevel: process.env.LOG_LEVEL?.trim() || "info",
  /** Text model for Mirra. The voice path does not read this. */
  get xaiChatModel(): string {
    return process.env.XAI_CHAT_MODEL?.trim() || "grok-4.7";
  },
  /**
   * grok-4.5 and newer reason by default at "high", which is slow for a chat
   * bubble. "low" is the setting xAI recommends for simple tool calling.
   */
  get mirraReasoningEffort(): "low" | "medium" | "high" | "xhigh" {
    const raw = process.env.MIRRA_REASONING_EFFORT?.trim().toLowerCase() || "low";
    if (raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") return raw;
    return "low";
  },
  /** Bearer token for GET /mirra/leads. Empty means the endpoint stays closed. */
  get leadsReadToken(): string {
    return process.env.LEADS_READ_TOKEN?.trim() || "";
  },
  /**
   * GET /mirra/leads. DSS_LEADS_READ_TOKEN when set, otherwise LEADS_READ_TOKEN.
   * Empty means the endpoint stays closed.
   */
  get dssLeadsReadToken(): string {
    return process.env.DSS_LEADS_READ_TOKEN?.trim() || this.leadsReadToken;
  },
  /**
   * GET /adi/leads. FORMULA_JON_LEADS_READ_TOKEN when set, otherwise LEADS_READ_TOKEN.
   * Empty means the endpoint stays closed.
   */
  get formulaJonLeadsReadToken(): string {
    return process.env.FORMULA_JON_LEADS_READ_TOKEN?.trim() || this.leadsReadToken;
  },
  /**
   * Comma-separated origins allowed to call Mirra. Empty uses the live site.
   * Localhost is added separately unless MIRRA_ALLOW_LOCALHOST=false.
   */
  get mirraAllowedOrigins(): string {
    return process.env.MIRRA_ALLOWED_ORIGINS?.trim() || "";
  },
  get mirraAllowLocalhost(): boolean {
    const raw = process.env.MIRRA_ALLOW_LOCALHOST?.trim().toLowerCase();
    return raw !== "false" && raw !== "0";
  },
  get mirraMaxUserTurns(): number {
    return clampInt(process.env.MIRRA_MAX_USER_TURNS, 16, 1, 40);
  },
  get mirraMaxMessageChars(): number {
    return clampInt(process.env.MIRRA_MAX_MESSAGE_CHARS, 1500, 200, 4000);
  },
  /** Overrides NOTIFY_TO_EMAIL for Mirra only. Unset keeps the shared address. */
  get mirraNotifyToEmail(): string {
    return process.env.MIRRA_NOTIFY_TO_EMAIL?.trim() || "";
  },
  /** Extra copy for Mirra. Unset means no BCC, which is how Mirra sends today. */
  get mirraNotifyBccEmail(): string {
    return process.env.MIRRA_NOTIFY_BCC_EMAIL?.trim() || "";
  },
  /**
   * Where ADI enquiry emails are addressed. Unset uses the school inbox
   * published on formulajondrivingschool.co.uk.
   */
  get adiNotifyToEmail(): string {
    return process.env.ADI_NOTIFY_TO_EMAIL?.trim() || "info@formulajondrivingschool.co.uk";
  },
  /**
   * BCC for ADI enquiry emails. Unset uses NOTIFY_TO_EMAIL (the address Mirra
   * uses). An empty value sends no BCC.
   */
  get adiNotifyBccEmail(): string {
    const raw = process.env.ADI_NOTIFY_BCC_EMAIL;
    if (raw === undefined) return process.env.NOTIFY_TO_EMAIL?.trim() || "";
    return raw.trim();
  },
  /**
   * Comma-separated origins allowed to call ADI. Empty uses the Formula Jon
   * site. Localhost is separate, via ADI_ALLOW_LOCALHOST.
   */
  get adiAllowedOrigins(): string {
    return process.env.ADI_ALLOWED_ORIGINS?.trim() || "";
  },
  get adiAllowLocalhost(): boolean {
    const raw = process.env.ADI_ALLOW_LOCALHOST?.trim().toLowerCase();
    return raw !== "false" && raw !== "0";
  },
  /** DualControl API origin. The form key is not part of this value. */
  get adiDualControlApiBase(): string {
    return process.env.ADI_DUALCONTROL_API_BASE?.trim() || "https://adiapp-backend.onrender.com/api";
  },
  /**
   * Secret form key for DualControl's public enquiry endpoint.
   * Empty means ADI does not call DualControl.
   */
  get adiDualControlFormKey(): string {
    return process.env.ADI_DUALCONTROL_FORM_KEY?.trim() || "";
  },
  /**
   * DualControl form for Formula Jon phone enquiries. Unset uses the ADI chat
   * key, which is Formula Jon's public enquiry form. An empty value turns the
   * voice copy off and leaves the website chat on that same key.
   */
  get formulaJonDualControlFormKey(): string {
    const raw = process.env.FORMULA_JON_DUALCONTROL_FORM_KEY;
    if (raw === undefined) return this.adiDualControlFormKey;
    return raw.trim();
  },
  /**
   * Formula Jon's Twilio number, in E.164. Empty until the 01737 number is
   * bought and this variable is set. Calls are not routed there before then.
   */
  get formulaJonTwilioNumber(): string {
    const raw = process.env.FORMULA_JON_TWILIO_NUMBER?.trim() || "";
    if (!raw) return "";
    return callerNumberFrom(raw) ?? "";
  },
  /**
   * Name she uses on Formula Jon calls. Default Amber Light, so she introduces
   * herself as Amber Light at Formula Jon. The DSS receptionist
   * does not read this.
   */
  get formulaJonAgentName(): string {
    const raw = process.env.FORMULA_JON_AGENT_NAME;
    const cleaned = (raw === undefined ? "Amber Light" : raw).replace(/[\r\n"]+/g, " ").trim().slice(0, 40);
    return cleaned || "Amber Light";
  },
  /** Jon's mobile. The published default is +44 7790 779687. */
  get formulaJonTransferNumber(): string {
    const raw = process.env.FORMULA_JON_TRANSFER_NUMBER?.trim() || "+447790779687";
    return callerNumberFrom(raw) || "+447790779687";
  },
  /** Formula Jon call emails. Unset uses the school inbox. */
  get formulaJonNotifyToEmail(): string {
    return process.env.FORMULA_JON_NOTIFY_TO_EMAIL?.trim() || "info@formulajondrivingschool.co.uk";
  },
  /**
   * BCC for Formula Jon call emails. Unset uses NOTIFY_TO_EMAIL (Grant).
   * An empty value sends no BCC.
   */
  get formulaJonNotifyBccEmail(): string {
    const raw = process.env.FORMULA_JON_NOTIFY_BCC_EMAIL;
    if (raw === undefined) return process.env.NOTIFY_TO_EMAIL?.trim() || "";
    return raw.trim();
  },
  /**
   * Optional second webhook signing secret, if registering Formula Jon's
   * number returns a different one. Unset means the DSS secret verifies every
   * number. When this is set and differs from that secret, each secret is
   * accepted only for its own dialled number.
   */
  get formulaJonWebhookSecret(): string {
    return process.env.FORMULA_JON_WEBHOOK_SECRET?.trim() || "";
  },
};

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function parseRetentionDays(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return 30;
  const days = Number(trimmed);
  if (!Number.isFinite(days) || days < 0) return 30;
  return days;
}

/** A set per-business value wins. A blank or missing one uses the shared variable. */
function retentionFrom(specific: string | undefined, shared: string | undefined): number {
  if (specific?.trim()) return parseRetentionDays(specific);
  return parseRetentionDays(shared);
}

export type MailBusiness = "dss" | "formula_jon" | "receptionist";

const MAIL_PREFIX: Record<MailBusiness, string> = {
  dss: "DSS",
  formula_jon: "FORMULA_JON",
  receptionist: "RECEPTIONIST",
};

export type MailProfile = {
  from: string;
  webhookUrl: string;
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string };
};

/**
 * Sender and transport for one business. Each DSS_*, FORMULA_JON_* or
 * RECEPTIONIST_* value overrides the shared NOTIFY_FROM_EMAIL, EMAIL_WEBHOOK_URL
 * or SMTP_* variable. A blank override is treated as unset.
 */
export function mailProfile(business: MailBusiness): MailProfile {
  const prefix = MAIL_PREFIX[business];
  const portText = firstSet(`${prefix}_SMTP_PORT`, "SMTP_PORT") ?? "587";
  const port = Number(portText);
  return {
    from: firstSet(`${prefix}_NOTIFY_FROM_EMAIL`, "NOTIFY_FROM_EMAIL") || "amber@drivingschoolsolutions.co.uk",
    webhookUrl: firstSet(`${prefix}_EMAIL_WEBHOOK_URL`, "EMAIL_WEBHOOK_URL") || "",
    smtp: {
      host: firstSet(`${prefix}_SMTP_HOST`, "SMTP_HOST") || "",
      port: Number.isFinite(port) ? port : 587,
      secure: (firstSet(`${prefix}_SMTP_SECURE`, "SMTP_SECURE") ?? "") === "true",
      user: firstSet(`${prefix}_SMTP_USER`, "SMTP_USER") || "",
      pass: firstSet(`${prefix}_SMTP_PASS`, "SMTP_PASS") || "",
    },
  };
}

function firstSet(specificName: string, sharedName: string): string | undefined {
  const specific = process.env[specificName];
  if (specific !== undefined && specific.trim()) return specific.trim();
  const shared = process.env[sharedName];
  if (shared !== undefined && shared.trim()) return shared.trim();
  return undefined;
}

export function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim());
}

export function hasEmailConfigured(): boolean {
  if (resendConfigured()) return true;
  for (const business of ["dss", "formula_jon", "receptionist"] as const) {
    const profile = mailProfile(business);
    if (profile.webhookUrl) return true;
    if (profile.smtp.host && config.notifyToEmail) return true;
  }
  return false;
}

/** Transport name for startup logs. Never includes secrets. */
export function emailTransportLabel(): string {
  if (resendConfigured()) return "Resend";
  for (const business of ["dss", "formula_jon", "receptionist"] as const) {
    if (mailProfile(business).webhookUrl) return "EMAIL_WEBHOOK_URL";
  }
  for (const business of ["dss", "formula_jon", "receptionist"] as const) {
    if (mailProfile(business).smtp.host) return "SMTP";
  }
  return "none";
}
