/** Who is on the set-up pages: a single-use emailed link, then a signed session cookie. */

import crypto from "node:crypto";
import type express from "express";
import { hashToken } from "../approval/tokens.js";
import type { Pool } from "../db/pool.js";

const COOKIE = "amber_session";
const LIFETIME_MS = 7 * 86_400_000;

const hmac = (secret: string, value: string) => crypto.createHmac("sha256", secret).update(value).digest("base64url");

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export async function startSession(
  res: express.Response,
  pool: Pool,
  clientId: string,
  secret: string,
  now: Date,
): Promise<void> {
  const result = await pool.query<{ id: string }>(
    "insert into sessions (client_id, role, csrf_secret, expires_at) values ($1, 'client', $2, $3) returning id",
    [clientId, crypto.randomBytes(32).toString("base64url"), new Date(now.getTime() + LIFETIME_MS)],
  );
  const { id } = result.rows[0];
  res.cookie(COOKIE, `${id}.${hmac(secret, id)}`, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/amber",
    maxAge: LIFETIME_MS,
  });
}

export type Session = { clientId: string; csrf: string };

export async function readSession(
  req: express.Request,
  pool: Pool,
  secret: string,
  now: Date,
): Promise<Session | undefined> {
  const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
  const [id, signature] = (value ?? "").split(".");
  if (!id || !signature || !same(signature, hmac(secret, id))) return undefined;
  const result = await pool.query<{ client_id: string; csrf_secret: string }>(
    "select client_id, csrf_secret from sessions where id = $1 and role = 'client' and expires_at > $2",
    [id, now],
  );
  const row = result.rows[0];
  return row && { clientId: row.client_id, csrf: hmac(row.csrf_secret, "csrf") };
}

export const csrfMatches = (session: Session, given: unknown): boolean =>
  typeof given === "string" && same(given, session.csrf);

/** Returns the client the link was for, once. */
export async function consumeMagicLink(pool: Pool, token: string, now: Date): Promise<string | undefined> {
  const result = await pool.query<{ client_id: string }>(
    `update magic_links set used_at = $2
      where token_hash = $1 and purpose = 'onboarding' and used_at is null and expires_at > $2
      returning client_id`,
    [hashToken(token), now],
  );
  return result.rows[0]?.client_id;
}
