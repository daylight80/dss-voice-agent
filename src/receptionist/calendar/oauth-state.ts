/** One-time connection requests: a state tied to one school, and a PKCE verifier kept encrypted. */

import crypto from "node:crypto";
import type pg from "pg";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import type { ProviderName } from "./types.js";

const TTL_MS = 10 * 60_000;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest();

export async function createConnectRequest(
  pool: pg.Pool,
  input: { clientId: string; provider: ProviderName; appSessionId: string; encryptionKey: Buffer; now: Date },
): Promise<{ state: string; codeChallenge: string }> {
  const state = crypto.randomBytes(32).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    `insert into calendar_connect_requests (state_hash, client_id, provider, app_session_id, code_verifier_enc, expires_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      sha256(state).toString("hex"),
      input.clientId,
      input.provider,
      input.appSessionId,
      encryptSecret(verifier, input.encryptionKey),
      new Date(input.now.getTime() + TTL_MS),
    ],
  );
  return { state, codeChallenge: sha256(verifier).toString("base64url") };
}

/** Marks the request used in the same statement that reads it, so it works once. */
export async function useConnectRequest(
  pool: pg.Pool,
  input: { state: string; provider: ProviderName; encryptionKey: Buffer; now: Date },
): Promise<{ clientId: string; codeVerifier: string } | "expired"> {
  const found = await pool.query<{ client_id: string; code_verifier_enc: string; expires_at: Date }>(
    `update calendar_connect_requests set used_at = $3
     where state_hash = $1 and provider = $2 and used_at is null
     returning client_id, code_verifier_enc, expires_at`,
    [sha256(input.state).toString("hex"), input.provider, input.now],
  );
  const row = found.rows[0];
  if (!row || row.expires_at.getTime() <= input.now.getTime()) return "expired";
  return { clientId: row.client_id, codeVerifier: decryptSecret(row.code_verifier_enc, input.encryptionKey) };
}
