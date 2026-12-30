// The admin password: one account, ADMIN_EMAIL. Nothing here logs or returns a password or hash.
import type pg from "pg";
import { hashPassword, PASSWORD_MAX_LENGTH, PLACEHOLDER_HASH, verifyPassword } from "../companion/password.js";
import { receptionistConfig } from "../config.js";
import { withTransaction } from "../db/pool.js";
import { newToken } from "../tokens.js";

export const ADMIN_PASSWORD_MIN_LENGTH = 12;
export const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;

export function adminPasswordProblem(password: string, confirm: string): string | undefined {
  if (password.length < ADMIN_PASSWORD_MIN_LENGTH) return `Use at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`;
  if (password.length > PASSWORD_MAX_LENGTH) return `Use no more than ${PASSWORD_MAX_LENGTH} characters.`;
  if (password !== confirm) return "The two passwords do not match.";
  return undefined;
}

async function audit(db: pg.Pool | pg.PoolClient, action: string): Promise<void> {
  await db.query("insert into audit_log (actor, action) values ('grant', $1)", [action]);
}

export async function createAdminSession(db: pg.Pool | pg.PoolClient, signedInWith: "link" | "password", now: Date): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into sessions (role, csrf_secret, expires_at, signed_in_with) values ('admin', $1, $2, $3) returning id`,
    [newToken().token, new Date(now.getTime() + ADMIN_SESSION_MS), signedInWith],
  );
  await audit(db, signedInWith === "link" ? "admin_link_sign_in" : "admin_password_sign_in");
  return rows[0].id;
}

export async function clearLockout(db: pg.Pool | pg.PoolClient): Promise<void> {
  await db.query("update admin_auth set failed_count = 0, failed_window_started_at = null, locked_until = null, updated_at = now()");
}

/** Saves the password and ends every other admin session. */
export async function setAdminPassword(pool: pg.Pool, input: { sessionId: string; password: string; now: Date }): Promise<void> {
  const hash = await hashPassword(input.password);
  await withTransaction(pool, async (db) => {
    const had = await db.query("select 1 from admin_auth where password_hash is not null for update");
    await db.query(
      `insert into admin_auth (id, password_hash, password_changed_at) values (true, $1, $2)
       on conflict (id) do update set password_hash = $1, password_changed_at = $2, updated_at = now()`,
      [hash, input.now],
    );
    await clearLockout(db);
    await db.query("delete from sessions where role = 'admin' and id <> $1", [input.sessionId]);
    await audit(db, had.rowCount ? "admin_password_changed" : "admin_password_set");
  });
}

export type PasswordSignIn =
  | { ok: true; sessionId: string }
  | { ok: false; lockedForSeconds: number }
  /** `justLocked` is true once per lockout, so one alert is sent. */
  | { ok: false; lockedForSeconds: 0; justLocked: boolean };

/** The row lock makes attempts take turns, so parallel guesses cannot slip past the lockout. */
export async function signInWithPassword(pool: pg.Pool, email: string, password: string, now: Date): Promise<PasswordSignIn> {
  return withTransaction(pool, async (db): Promise<PasswordSignIn> => {
    await db.query("insert into admin_auth (id) values (true) on conflict do nothing");
    const { rows } = await db.query<{
      password_hash: string | null;
      failed_count: number;
      failed_window_started_at: Date | null;
      locked_until: Date | null;
    }>("select password_hash, failed_count, failed_window_started_at, locked_until from admin_auth for update");
    const row = rows[0];
    // Always one scrypt check, so timing says nothing about the email or whether a password is set.
    const matched = await verifyPassword(password.slice(0, PASSWORD_MAX_LENGTH + 1), row.password_hash ?? PLACEHOLDER_HASH);
    const lockedMs = (row.locked_until?.getTime() ?? 0) - now.getTime();
    if (lockedMs > 0) return { ok: false, lockedForSeconds: Math.ceil(lockedMs / 1000) };

    const allowed = receptionistConfig.adminEmail.trim().toLowerCase();
    const emailMatches = allowed !== "" && email.trim().toLowerCase() === allowed;
    if (matched && emailMatches && row.password_hash && password.length <= PASSWORD_MAX_LENGTH) {
      await clearLockout(db);
      return { ok: true, sessionId: await createAdminSession(db, "password", now) };
    }

    const started = row.failed_window_started_at;
    const inWindow = started !== null && now.getTime() - started.getTime() < WINDOW_MS;
    const count = (inWindow ? row.failed_count : 0) + 1;
    const lock = count >= MAX_FAILURES;
    await db.query(
      "update admin_auth set failed_count = $1, failed_window_started_at = $2, locked_until = $3, updated_at = now()",
      [lock ? 0 : count, lock ? null : inWindow ? started : now, lock ? new Date(now.getTime() + WINDOW_MS) : null],
    );
    await audit(db, "admin_password_sign_in_failed");
    if (lock) await audit(db, "admin_password_locked");
    return { ok: false, lockedForSeconds: 0, justLocked: lock };
  });
}
