/**
 * Environment for the receptionist-for-clients module. The module is off unless
 * RECEPTIONIST_ENABLED is "true", so the existing deploy needs none of this.
 * Error messages name variables, never their values.
 */

import { toE164 } from "../caller-number.js";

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
