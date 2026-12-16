import crypto from "node:crypto";
import type express from "express";
import type pg from "pg";
import { hashToken } from "../tokens.js";
import { newToken } from "../tokens.js";

export type ClientSession = { id: string; clientId: string; csrfSecret: string };

export async function consumeMagicLink(
  pool: pg.Pool,
  token: string,
  now: Date,
): Promise<{ ok: true; sessionId: string } | { ok: false }> {
  const found = await pool.query<{ id: string; client_id: string | null; expires_at: Date; used_at: Date | null }>(
    `select id, client_id, expires_at, used_at from magic_links
     where token_hash = $1 and purpose = 'onboarding'`,
    [hashToken(token)],
  );
  const link = found.rows[0];
  if (!link?.client_id || link.used_at || new Date(link.expires_at).getTime() <= now.getTime()) return { ok: false };
  const { token: csrfSecret } = newToken();
  const session = await pool.query<{ id: string }>(
    `insert into sessions (client_id, role, csrf_secret, expires_at) values ($1, 'client', $2, $3) returning id`,
    [link.client_id, csrfSecret, new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)],
  );
  await pool.query("update magic_links set used_at = $2 where id = $1", [link.id, now]);
  return { ok: true, sessionId: session.rows[0].id };
}

export function writeSessionCookie(res: express.Response, sessionId: string): void {
  res.cookie("amber_session", sessionId, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/amber",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

export async function readClientSession(pool: pg.Pool, req: express.Request, now: Date): Promise<ClientSession | undefined> {
  const id = readCookie(req, "amber_session");
  if (!id) return undefined;
  const found = await pool.query<{ id: string; client_id: string | null; csrf_secret: string; expires_at: Date }>(
    `select id, client_id, csrf_secret, expires_at from sessions where id = $1 and role = 'client'`,
    [id],
  );
  const row = found.rows[0];
  if (!row?.client_id || new Date(row.expires_at).getTime() <= now.getTime()) return undefined;
  return { id: row.id, clientId: row.client_id, csrfSecret: row.csrf_secret };
}

export function csrfToken(secret: string): string {
  return crypto.createHmac("sha256", secret).update("onboarding").digest("base64url");
}

export function csrfMatches(secret: string, token: string): boolean {
  const expected = csrfToken(secret);
  const left = Buffer.from(expected);
  const right = Buffer.from(token);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readCookie(req: express.Request, name: string): string {
  const header = req.header("cookie") ?? "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${name}=`)) continue;
    return decodeURIComponent(trimmed.slice(name.length + 1));
  }
  return "";
}
