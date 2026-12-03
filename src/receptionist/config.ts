/**
 * Environment for the receptionist-for-clients module. The module is off unless
 * RECEPTIONIST_ENABLED is "true", so the existing deploy needs none of this.
 * Error messages name variables, never their values.
 */

import { z } from "zod";
import { toE164 } from "../caller-number.js";
import { PLAN_KEYS, type PackSize, type PlanKey } from "./plans.js";

export type Env = Record<string, string | undefined>;

export type ReceptionistDbConfig = {
  databaseUrl: string;
  /** 32 bytes, for secrets stored in the database. */
  encryptionKey: Buffer;
};

export function receptionistEnabled(env: Env = process.env): boolean {
  return env.RECEPTIONIST_ENABLED?.trim().toLowerCase() === "true";
}

export function receptionistDbConfig(env: Env = process.env): ReceptionistDbConfig {
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  const keyText = env.APP_ENCRYPTION_KEY?.trim() ?? "";
  const missing = [
    databaseUrl ? "" : "DATABASE_URL",
    keyText ? "" : "APP_ENCRYPTION_KEY",
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`RECEPTIONIST_ENABLED is true but these variables are not set: ${missing.join(", ")}`);
  }
  const encryptionKey = Buffer.from(keyText, "base64");
  if (encryptionKey.length !== 32) {
    throw new Error("APP_ENCRYPTION_KEY must be 32 random bytes, base64 encoded");
  }
  return { databaseUrl, encryptionKey };
}

export const CAP_BEHAVIOURS = ["message_only", "transfer", "voicemail_hangup"] as const;
export type CapBehaviour = (typeof CAP_BEHAVIOURS)[number];

/** Do unused top-up minutes carry into the next period? Not decided, so no. */
export function topupRollover(env: Env = process.env): boolean {
  return env.TOPUP_ROLLOVER?.trim().toLowerCase() === "true";
}

function capBehaviour(env: Env): CapBehaviour {
  const raw = env.CAP_BEHAVIOUR?.trim() || "message_only";
  const found = CAP_BEHAVIOURS.find((value) => value === raw);
  if (!found) throw new Error(`CAP_BEHAVIOUR must be one of: ${CAP_BEHAVIOURS.join(", ")}`);
  return found;
}

export type ReceptionistCallConfig = {
  /** Callers answered before a client is live. */
  testNumbers: ReadonlySet<string>;
  maxConcurrentCalls: number;
  maxCallSeconds: number;
  /** What happens to a live call once the minutes are used up. */
  capBehaviour: CapBehaviour;
};

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above zero`);
  return value;
}

export function receptionistCallConfig(env: Env = process.env): ReceptionistCallConfig {
  const numbers = [env.TWILIO_TEST_CALLER_NUMBER ?? "", ...(env.TEST_ALLOWED_NUMBERS ?? "").split(",")];
  return {
    testNumbers: new Set(numbers.map((n) => toE164(n)).filter((n): n is string => Boolean(n))),
    maxConcurrentCalls: positiveInt(env, "MAX_CONCURRENT_CALLS_PER_CLIENT", 2),
    maxCallSeconds: positiveInt(env, "MAX_CALL_SECONDS", 900),
    capBehaviour: capBehaviour(env),
  };
}

/** Proposed prices in pence, not yet confirmed, so never shown to a client by default. */
const PROPOSED_TOPUPS = {
  entry: { "50": 1500, "100": 3000 },
  plan200: { "50": 1250, "100": 2500 },
  plan300: { "50": 1000, "100": 2000 },
};

const pence = z.number().int().positive();
const packs = z.object({ "50": pence, "100": pence });
const topupSchema = z.object({ entry: packs, plan200: packs, plan300: packs });

export type BillingConfig = {
  secretKey: string;
  webhookSecret: string;
  prices: Record<PlanKey, string>;
  publicBaseUrl: string;
  productUrl: string;
  signingSecret: string;
  sessionSecret: string;
  thankYouUrl: string;
  etaText: string;
  /** The only address that can sign in to the admin area. Empty: nobody can. */
  adminEmail: string;
  /** Where Grant's approval requests go. */
  approvalEmail: string;
  /** Policy pages named in the welcome email. Grant supplies them. */
  links: { privacy?: string; terms?: string; dataProcessing?: string };
  allowPromoCodes: boolean;
  topupPrices: Record<PlanKey, Record<PackSize, number>>;
  topupPricesConfirmed: boolean;
  topupRollover: boolean;
  retentionDays: number;
  releaseGraceDays: number;
  paymentGraceDays: number;
  /** Where Grant is told about new, failed and closed accounts. */
  notifyEmail: string;
};

const PRICE_VARIABLES: Record<PlanKey, string> = {
  entry: "STRIPE_PRICE_ENTRY",
  plan200: "STRIPE_PRICE_PLAN200",
  plan300: "STRIPE_PRICE_PLAN300",
};

const flag = (env: Env, name: string) => env[name]?.trim().toLowerCase() === "true";

export function billingConfig(env: Env = process.env): BillingConfig {
  const required = [
    "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", ...Object.values(PRICE_VARIABLES),
    "PUBLIC_BASE_URL", "APPROVAL_SIGNING_SECRET", "SESSION_SECRET",
  ];
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length) {
    throw new Error(`RECEPTIONIST_ENABLED is true but these variables are not set: ${missing.join(", ")}`);
  }
  const value = (name: string) => env[name]!.trim();
  for (const name of ["APPROVAL_SIGNING_SECRET", "SESSION_SECRET"]) {
    if (value(name).length < 32) throw new Error(`${name} must be at least 32 characters`);
  }

  let topupPrices;
  try {
    topupPrices = topupSchema.parse(
      env.TOPUP_PRICES_JSON?.trim() ? JSON.parse(env.TOPUP_PRICES_JSON) : PROPOSED_TOPUPS,
    );
  } catch {
    throw new Error("TOPUP_PRICES_JSON must give a 50 and 100 minute price in pence for entry, plan200 and plan300");
  }

  return {
    secretKey: value("STRIPE_SECRET_KEY"),
    webhookSecret: value("STRIPE_WEBHOOK_SECRET"),
    prices: Object.fromEntries(PLAN_KEYS.map((plan) => [plan, value(PRICE_VARIABLES[plan])])) as Record<PlanKey, string>,
    publicBaseUrl: value("PUBLIC_BASE_URL").replace(/\/+$/, ""),
    productUrl:
      env.WP_PRODUCT_URL?.trim() ||
      "https://drivingschoolsolutions.co.uk/services/ai-voice-receptionist-for-driving-schools/",
    signingSecret: value("APPROVAL_SIGNING_SECRET"),
    sessionSecret: value("SESSION_SECRET"),
    thankYouUrl: env.WP_THANK_YOU_URL?.trim() || "https://drivingschoolsolutions.co.uk/amber-thank-you/",
    etaText: env.ONBOARDING_ETA_TEXT?.trim() || "usually within two working days",
    allowPromoCodes: flag(env, "STRIPE_ALLOW_PROMO_CODES"),
    topupPrices,
    topupPricesConfirmed: flag(env, "TOPUP_PRICES_CONFIRMED"),
    topupRollover: topupRollover(env),
    retentionDays: positiveInt(env, "DEFAULT_RETENTION_DAYS", 30),
    releaseGraceDays: positiveInt(env, "NUMBER_RELEASE_GRACE_DAYS", 30),
    paymentGraceDays: positiveInt(env, "PAYMENT_FAILED_GRACE_DAYS", 7),
    notifyEmail: env.NOTIFY_TO_EMAIL?.trim() || "",
    adminEmail: env.ADMIN_EMAIL?.trim() || "",
    approvalEmail: env.ADMIN_APPROVAL_EMAIL?.trim() || env.NOTIFY_TO_EMAIL?.trim() || "",
    links: {
      privacy: env.PRIVACY_URL?.trim() || undefined,
      terms: env.TERMS_URL?.trim() || undefined,
      dataProcessing: env.DPA_URL?.trim() || undefined,
    },
  };
}

export type ProvisioningConfig = {
  /** On unless PROVISIONING_DRY_RUN is exactly "false". */
  dryRun: boolean;
  numberType: "mobile" | "local";
  bundleSid: string;
  addressSid?: string;
  maxPurchasesPerDay: number;
  trunkSecure: boolean;
  /** Twilio's SIP address ranges, if xAI should accept calls from nowhere else. */
  sipCidrs: string[];
  /** The business account number that rings each new client. */
  testCaller: string;
  /** Present only when not a dry run. */
  twilio?: { accountSid: string; keySid: string; keySecret: string };
};

export function provisioningConfig(env: Env = process.env): ProvisioningConfig {
  const dryRun = env.PROVISIONING_DRY_RUN?.trim().toLowerCase() !== "false";
  const numberType = env.NUMBER_TYPE?.trim() || "mobile";
  if (numberType !== "mobile" && numberType !== "local") throw new Error("NUMBER_TYPE must be mobile or local");
  const bundleName = numberType === "mobile" ? "TWILIO_MOBILE_BUNDLE_SID" : "TWILIO_LOCAL_BUNDLE_SID";
  if (!dryRun) {
    const missing = ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TEST_CALLER_NUMBER", bundleName]
      .filter((name) => !env[name]?.trim());
    if (missing.length) throw new Error(`PROVISIONING_DRY_RUN is false but these variables are not set: ${missing.join(", ")}`);
  }
  return {
    dryRun,
    testCaller: toE164(env.TWILIO_TEST_CALLER_NUMBER ?? "") ?? "",
    numberType,
    bundleSid: dryRun ? "dry-run-bundle" : env[bundleName]!.trim(),
    addressSid: env.TWILIO_ADDRESS_SID?.trim() || undefined,
    maxPurchasesPerDay: positiveInt(env, "MAX_NUMBER_PURCHASES_PER_DAY", 3),
    trunkSecure: env.TWILIO_TRUNK_SECURE?.trim().toLowerCase() === "true",
    sipCidrs: (env.TWILIO_SIP_CIDRS ?? "").split(",").map((part) => part.trim()).filter(Boolean),
    twilio: dryRun ? undefined : {
      accountSid: env.TWILIO_ACCOUNT_SID!.trim(),
      keySid: env.TWILIO_API_KEY_SID!.trim(),
      keySecret: env.TWILIO_API_KEY_SECRET!.trim(),
    },
  };
}
