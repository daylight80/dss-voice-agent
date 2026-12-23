import crypto from "node:crypto";
import type pg from "pg";
import { hashToken, newToken } from "../tokens.js";

export const COMPANION_LINK_MINUTES = 15;
export const COMPANION_SESSION_DAYS = 30;

export type CompanionSession = { id: string; clientId: string };

const NEUTRAL = { ok: true as const, message: "If that email is on an AI Call Assist account, a sign-in code is on its way." };

export function neutralAuthResponse(): typeof NEUTRAL {
  return NEUTRAL;
}

export function newSixDigitCode(): { code: string; hash: string } {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  return { code, hash: hashToken(code) };
}

export async function findClientByOwnerEmail(
  pool: pg.Pool,
  email: string,
): Promise<{ id: string; contact_email: string; school_name: string | null; assistant_name: string | null } | undefined> {
  const result = await pool.query<{
    id: string;
    contact_email: string;
    school_name: string | null;
    assistant_name: string | null;
  }>(
    `select id, contact_email, school_name, assistant_name
     from clients
     where lower(contact_email) = lower($1)
       and status not in ('rejected', 'closed')
     order by created_at desc
     limit 1`,
    [email.trim()],
  );
  return result.rows[0];
}

export async function issueCompanionLink(
  pool: pg.Pool,
  clientId: string,
  now: Date,
): Promise<{ token: string; code: string }> {
  const { token, hash } = newToken();
  const { code, hash: codeHash } = newSixDigitCode();
  const expires = new Date(now.getTime() + COMPANION_LINK_MINUTES * 60 * 1000);
  await pool.query(
    `insert into magic_links (client_id, purpose, token_hash, code_hash, expires_at)
     values ($1, 'companion', $2, $3, $4)`,
    [clientId, hash, codeHash, expires],
  );
  return { token, code };
}

export async function consumeCompanionProof(
  pool: pg.Pool,
  input: { token?: string; email?: string; code?: string },
  now: Date,
): Promise<{ ok: true; clientId: string } | { ok: false }> {
  if (input.token?.trim()) {
    const found = await pool.query<{ id: string; client_id: string | null; expires_at: Date; used_at: Date | null }>(
      `select id, client_id, expires_at, used_at from magic_links
       where token_hash = $1 and purpose = 'companion'`,
      [hashToken(input.token.trim())],
    );
    return finishLink(pool, found.rows[0], now);
  }
  const email = input.email?.trim() ?? "";
  const code = input.code?.trim() ?? "";
  if (!email || !/^\d{6}$/.test(code)) return { ok: false };
  const client = await findClientByOwnerEmail(pool, email);
  if (!client) return { ok: false };
  const found = await pool.query<{ id: string; client_id: string | null; expires_at: Date; used_at: Date | null }>(
    `select id, client_id, expires_at, used_at from magic_links
     where client_id = $1 and purpose = 'companion' and code_hash = $2
     order by expires_at desc
     limit 1`,
    [client.id, hashToken(code)],
  );
  return finishLink(pool, found.rows[0], now);
}

export async function createAppSession(
  pool: pg.Pool,
  clientId: string,
  now: Date,
): Promise<{ token: string; expiresAt: Date }> {
  const { token, hash } = newToken();
  const expiresAt = new Date(now.getTime() + COMPANION_SESSION_DAYS * 24 * 60 * 60 * 1000);
  await pool.query(
    `insert into client_app_sessions (client_id, token_hash, expires_at) values ($1, $2, $3)`,
    [clientId, hash, expiresAt],
  );
  return { token, expiresAt };
}

export async function readAppSession(pool: pg.Pool, token: string, now: Date): Promise<CompanionSession | undefined> {
  if (!token) return undefined;
  const found = await pool.query<{ id: string; client_id: string; expires_at: Date; revoked_at: Date | null }>(
    `select id, client_id, expires_at, revoked_at from client_app_sessions where token_hash = $1`,
    [hashToken(token)],
  );
  const row = found.rows[0];
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= now.getTime()) return undefined;
  return { id: row.id, clientId: row.client_id };
}

export async function revokeAppSession(pool: pg.Pool, sessionId: string, now: Date): Promise<void> {
  await pool.query(`update client_app_sessions set revoked_at = $2 where id = $1 and revoked_at is null`, [sessionId, now]);
}

export function bearerToken(header: string | undefined): string {
  if (!header) return "";
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? "";
}

async function finishLink(
  pool: pg.Pool,
  link: { id: string; client_id: string | null; expires_at: Date; used_at: Date | null } | undefined,
  now: Date,
): Promise<{ ok: true; clientId: string } | { ok: false }> {
  if (!link?.client_id || link.used_at || new Date(link.expires_at).getTime() <= now.getTime()) return { ok: false };
  await pool.query("update magic_links set used_at = $2 where id = $1", [link.id, now]);
  return { ok: true, clientId: link.client_id };
}
