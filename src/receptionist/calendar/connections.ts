/** A school's calendar connection: who may have one, its tokens, and taking it away. Shared by all providers. */

import pg from "pg";
import { receptionistConfig } from "../config.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";
import { isReservedLiveNumber } from "../provisioning/live-number.js";
import { FORMULA_JON_APP_CLIENT_ID } from "../companion/formula-jon-copy.js";
import { googleProvider } from "./google.js";
import { CalendarError, errorCode, type CalendarProvider, type ProviderName } from "./types.js";

export type Connection = {
  client_id: string;
  provider: ProviderName;
  status: "connected" | "reconnect_needed";
  account_label: string | null;
  calendar_id: string;
  calendar_name: string;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_token_expires_at: Date | null;
  offer_times: boolean;
  add_provisional_entries: boolean;
  lesson_minutes: number;
  gap_minutes: number;
  days_ahead: number;
  minimum_notice_hours: number;
};

type Db = pg.Pool | pg.PoolClient;

/** How long housekeeping calls wait. Calls in progress use the shorter lookup timeout. */
export const HOUSEKEEPING_TIMEOUT_MS = 8000;

/** The provider, or undefined when its settings are missing. */
export function providerFor(name: ProviderName, fetchImpl?: typeof fetch): CalendarProvider | undefined {
  if (name !== "google") return undefined;
  const { googleCalendarClientId: clientId, googleCalendarClientSecret: clientSecret } = receptionistConfig;
  return clientId && clientSecret ? googleProvider({ clientId, clientSecret, fetchImpl }) : undefined;
}

/** May this school have a calendar at all? Never the DSS or Formula Jon lines, and never a closed school. */
export async function calendarAllowed(db: Db, clientId: string): Promise<boolean> {
  if (!receptionistConfig.calendarEnabled || !providerFor("google")) return false;
  if (clientId === FORMULA_JON_APP_CLIENT_ID) return false;
  const found = await db.query<{ plan: string; status: string; numbers: string[] }>(
    `select plan::text, status::text,
            coalesce((select array_agg(e164) from client_numbers n where n.client_id = c.id and n.released_at is null), '{}') as numbers
     from clients c where id = $1`,
    [clientId],
  );
  const row = found.rows[0];
  if (!row || row.status === "closed" || row.status === "rejected") return false;
  return receptionistConfig.calendarPlans.includes(row.plan) && !row.numbers.some(isReservedLiveNumber);
}

export async function loadConnection(db: Db, clientId: string): Promise<Connection | undefined> {
  const found = await db.query<Connection>("select * from calendar_connections where client_id = $1", [clientId]);
  return found.rows[0];
}

export async function noteError(db: Db, clientId: string, code: string): Promise<void> {
  await db.query(
    `update calendar_connections
     set last_error_at = now(), last_error_code = $2, updated_at = now(),
         status = case when $2 = 'invalid_grant' then 'reconnect_needed' else status end
     where client_id = $1`,
    [clientId, code],
  );
}

/** An access token with at least two minutes left, refreshing and storing a new one if needed. */
export async function accessToken(
  db: Db,
  connection: Connection,
  input: { provider: CalendarProvider; encryptionKey: Buffer; now: Date; signal: AbortSignal },
): Promise<string> {
  const expires = connection.access_token_expires_at?.getTime() ?? 0;
  if (connection.access_token_enc && expires > input.now.getTime() + 2 * 60_000) {
    return decryptSecret(connection.access_token_enc, input.encryptionKey);
  }
  try {
    const tokens = await input.provider.refresh(decryptSecret(connection.refresh_token_enc, input.encryptionKey), input.signal);
    await db.query(
      `update calendar_connections set access_token_enc = $2, access_token_expires_at = $3,
              refresh_token_enc = coalesce($4, refresh_token_enc), updated_at = now()
       where client_id = $1`,
      [
        connection.client_id,
        encryptSecret(tokens.accessToken, input.encryptionKey),
        tokens.expiresAt,
        tokens.refreshToken ? encryptSecret(tokens.refreshToken, input.encryptionKey) : null,
      ],
    );
    return tokens.accessToken;
  } catch (err) {
    if (err instanceof CalendarError && err.code === "invalid_grant") await noteError(db, connection.client_id, err.code);
    throw err;
  }
}

/** Ask the provider to forget us. A failure is logged as a short code; our copy goes regardless. */
export async function revokeToken(connection: Connection, encryptionKey?: Buffer, fetchImpl?: typeof fetch): Promise<void> {
  try {
    const provider = providerFor(connection.provider, fetchImpl);
    if (!provider) throw new CalendarError("not_configured");
    const token = decryptSecret(connection.refresh_token_enc, encryptionKey ?? receptionistConfig.encryptionKey());
    await provider.revoke(token, AbortSignal.timeout(HOUSEKEEPING_TIMEOUT_MS));
  } catch (err) {
    console.error("[calendar] revoke failed", errorCode(err));
  }
}

/**
 * Changes to one school's connection take turns, on its own row. Closing and deletion update that
 * row first, so they queue here too.
 */
export async function lockSchool(db: pg.PoolClient, clientId: string): Promise<void> {
  await db.query("select 1 from clients where id = $1 for update", [clientId]);
}

/** A signed-in app session of this school that still works. */
export async function appSessionValid(db: Db, sessionId: string | null, clientId: string, now: Date): Promise<boolean> {
  if (!sessionId) return false;
  const found = await db.query(
    "select 1 from client_app_sessions where id = $1 and client_id = $2 and revoked_at is null and expires_at > $3",
    [sessionId, clientId, now],
  );
  return found.rowCount === 1;
}

type Removal = {
  actor: string;
  encryptionKey?: Buffer;
  fetchImpl?: typeof fetch;
  wait?: boolean;
  /** For a school that is closing or being deleted: forget which calendars it had, too. */
  forgetCalendars?: boolean;
};

/** Deletes our copy of everything and returns the connection that was there, if any. */
async function deleteRecords(db: pg.PoolClient, clientId: string, input: Removal): Promise<Connection | undefined> {
  await lockSchool(db, clientId);
  const connection = await loadConnection(db, clientId);
  await db.query("delete from calendar_connect_requests where client_id = $1", [clientId]);
  // Not revoked: that cancels the whole grant for an account, which another connection may rely on.
  await db.query("delete from calendar_pending_connections where client_id = $1", [clientId]);
  await db.query("delete from calendar_entries where client_id = $1", [clientId]);
  if (input.forgetCalendars) await db.query("delete from calendar_remembered_calendars where client_id = $1", [clientId]);
  if (!connection) return undefined;
  await db.query("delete from calendar_connections where client_id = $1", [clientId]);
  await db.query("insert into audit_log (actor, action, client_id, meta) values ($1, 'calendar_disconnected', $2, $3::jsonb)", [
    input.actor,
    clientId,
    JSON.stringify({ provider: connection.provider }),
  ]);
  return connection;
}

/**
 * Disconnect a school: delete the tokens and our records, then revoke. Events already in the
 * school's calendar belong to the school and stay. With `wait: false` the revoke runs behind, so a
 * transaction is not held open while the provider answers.
 */
export async function removeConnection(db: Db, clientId: string, input: Removal): Promise<void> {
  const connection =
    db instanceof pg.Pool ? await withTransaction(db, (tx) => deleteRecords(tx, clientId, input)) : await deleteRecords(db, clientId, input);
  if (!connection) return;
  const revoked = revokeToken(connection, input.encryptionKey, input.fetchImpl);
  if (input.wait !== false) await revoked;
}

export type EntryRow = { id: string; provider_event_id: string | null };

/** For caller erasure: take these provisional events off the school's calendar. Returns how many could not be. */
export async function deleteRemoteEntries(pool: pg.Pool, clientId: string, entries: EntryRow[]): Promise<number> {
  const events = entries.filter((entry) => entry.provider_event_id);
  if (!events.length) return 0;
  let failed = 0;
  try {
    const connection = await loadConnection(pool, clientId);
    const provider = connection && providerFor(connection.provider);
    if (!connection || !provider) return events.length;
    const signal = AbortSignal.timeout(HOUSEKEEPING_TIMEOUT_MS);
    const token = await accessToken(pool, connection, {
      provider,
      encryptionKey: receptionistConfig.encryptionKey(),
      now: new Date(),
      signal,
    });
    for (const entry of events) {
      await provider.deleteEntry(token, connection.calendar_id, entry.provider_event_id!, signal).catch(() => {
        failed += 1;
      });
    }
  } catch (err) {
    console.error("[calendar] could not remove entries", errorCode(err));
    return events.length;
  }
  return failed;
}
