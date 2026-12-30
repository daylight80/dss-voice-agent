/**
 * One-time connection requests: a state tied to one school, the app session that asked and the
 * browser that opened the link, with a PKCE verifier kept encrypted.
 */

import crypto from "node:crypto";
import type pg from "pg";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import type { ProviderName } from "./types.js";

const TTL_MS = 10 * 60_000;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest();
export const hashOf = (value: string) => sha256(value).toString("hex");

export type ConnectRequest = {
  stateHash: string;
  clientId: string;
  appSessionId: string | null;
  codeVerifier: string;
  codeChallenge: string;
  expiresAt: Date;
  nonceHash: string | null;
  used: boolean;
};

export async function createConnectRequest(
  pool: pg.Pool,
  input: { clientId: string; provider: ProviderName; appSessionId: string; encryptionKey: Buffer; now: Date },
): Promise<string> {
  const state = crypto.randomBytes(32).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    `insert into calendar_connect_requests (state_hash, client_id, provider, app_session_id, code_verifier_enc, expires_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      hashOf(state),
      input.clientId,
      input.provider,
      input.appSessionId,
      encryptSecret(verifier, input.encryptionKey),
      new Date(input.now.getTime() + TTL_MS),
    ],
  );
  return state;
}

/** Looks without consuming, so a visitor who fails a check changes nothing. */
export async function readConnectRequest(
  pool: pg.Pool,
  input: { state: string; provider: ProviderName; encryptionKey: Buffer },
): Promise<ConnectRequest | undefined> {
  const found = await pool.query<{
    state_hash: string;
    client_id: string;
    app_session_id: string | null;
    code_verifier_enc: string;
    expires_at: Date;
    browser_nonce_hash: string | null;
    used_at: Date | null;
  }>("select * from calendar_connect_requests where state_hash = $1 and provider = $2", [hashOf(input.state), input.provider]);
  const row = found.rows[0];
  if (!row) return undefined;
  const codeVerifier = decryptSecret(row.code_verifier_enc, input.encryptionKey);
  return {
    stateHash: row.state_hash,
    clientId: row.client_id,
    appSessionId: row.app_session_id,
    codeVerifier,
    codeChallenge: sha256(codeVerifier).toString("base64url"),
    expiresAt: row.expires_at,
    nonceHash: row.browser_nonce_hash,
    used: row.used_at !== null,
  };
}

/** The first browser wins. Returns false if another has already been bound. */
export async function bindBrowser(pool: pg.Pool, stateHash: string, nonceHash: string): Promise<boolean> {
  const bound = await pool.query(
    "update calendar_connect_requests set browser_nonce_hash = $2 where state_hash = $1 and browser_nonce_hash is null and used_at is null",
    [stateHash, nonceHash],
  );
  return bound.rowCount === 1;
}

/** Marks the request used in the same statement that checks it, so it works once. */
export async function useConnectRequest(pool: pg.Pool, stateHash: string, now: Date): Promise<boolean> {
  const used = await pool.query(
    "update calendar_connect_requests set used_at = $2 where state_hash = $1 and used_at is null and expires_at > $2",
    [stateHash, now],
  );
  return used.rowCount === 1;
}
