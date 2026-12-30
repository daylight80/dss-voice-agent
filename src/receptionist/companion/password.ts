import crypto from "node:crypto";
import type pg from "pg";
import { findClientByOwnerEmail } from "./auth.js";

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

const KEY_LENGTH = 64;
const SCRYPT = { N: 16384, r: 8, p: 5, maxmem: 64 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export function passwordProblem(password: string): string | undefined {
  if (password.length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (password.length > PASSWORD_MAX_LENGTH) return `Use no more than ${PASSWORD_MAX_LENGTH} characters.`;
  return undefined;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = await derive(password, Buffer.from(salt, "base64"));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// Checked when there is no account or no password, so every refusal takes about as long.
export const PLACEHOLDER_HASH = `scrypt$${Buffer.alloc(16).toString("base64")}$${Buffer.alloc(KEY_LENGTH).toString("base64")}`;

export async function checkPasswordLogin(pool: pg.Pool, email: string, password: string): Promise<string | undefined> {
  if (!email || !password || password.length > PASSWORD_MAX_LENGTH) return undefined;
  const client = await findClientByOwnerEmail(pool, email);
  const found = client
    ? await pool.query<{ password_hash: string | null }>("select password_hash from clients where id = $1", [client.id])
    : undefined;
  const stored = found?.rows[0]?.password_hash;
  const ok = await verifyPassword(password, stored ?? PLACEHOLDER_HASH);
  return ok && client && stored ? client.id : undefined;
}

/**
 * Saves the password and signs out every other device. Push tokens are not tied to a
 * session, so all are removed and the device that made the change registers again.
 */
export async function setPassword(
  pool: pg.Pool,
  input: { clientId: string; sessionId: string; password: string; now: Date },
): Promise<void> {
  const hash = await hashPassword(input.password);
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("update clients set password_hash = $2 where id = $1", [input.clientId, hash]);
    await db.query(
      "update client_app_sessions set revoked_at = $3 where client_id = $1 and id <> $2 and revoked_at is null",
      [input.clientId, input.sessionId, input.now],
    );
    await db.query("delete from client_push_tokens where client_id = $1", [input.clientId]);
    await db.query("commit");
  } catch (err) {
    await db.query("rollback");
    throw err;
  } finally {
    db.release();
  }
}
