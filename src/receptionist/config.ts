/**
 * Environment for the receptionist-for-clients module. The module is off unless
 * RECEPTIONIST_ENABLED is "true", so the existing deploy needs none of this.
 * Error messages name variables, never their values.
 */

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
