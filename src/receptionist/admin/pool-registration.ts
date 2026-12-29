import type pg from "pg";
import { toE164 } from "../../caller-number.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";
import { isReservedLiveNumber } from "../provisioning/live-number.js";
import { ServiceError, type HttpDeps } from "../provisioning/request.js";
import { locked } from "../provisioning/run.js";
import { createPoolXaiClient } from "../provisioning/xai-pool.js";
import { checkPoolNumber } from "./pool.js";

export type RegistrationDeps = HttpDeps & { encryptionKey: Buffer; publicBaseUrl: string; apiKey: string };

export type Outcome = { ok: true } | { ok: false; error: string };

type Row = { id: string; e164: string; state: string; registration_cleanup_xai_id: string | null };

const IN_PROGRESS = "Registration is already in progress for that number. Wait a moment, then reload admin.";
const fail = (error: string): Outcome => ({ ok: false, error });

/** Every admin action on one number takes this lock, so two cannot run at once. */
async function withNumber(pool: pg.Pool, e164: string, fn: () => Promise<Outcome>): Promise<Outcome> {
  return (await locked(pool, `pool-number:${e164}`, false, fn)) ?? fail(IN_PROGRESS);
}

async function withPendingRow(pool: pg.Pool, poolId: string, fn: (row: Row) => Promise<Outcome>, done: Outcome): Promise<Outcome> {
  const read = async () =>
    (await pool.query<Row>("select id, e164, state, registration_cleanup_xai_id from number_pool where id = $1", [poolId])).rows[0];
  const found = await read();
  if (!found) return fail("That pool number was not found.");
  return withNumber(pool, found.e164, async () => {
    const row = await read();
    if (!row) return fail("That pool number was not found.");
    return row.state === "pending_registration" ? fn(row) : done;
  });
}

function setupError(deps: RegistrationDeps): string | undefined {
  if (!deps.apiKey) return "XAI_API_KEY is not set, so nothing was done.";
  let protocol = "";
  try {
    protocol = new URL(deps.publicBaseUrl).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "https:") return "PUBLIC_BASE_URL must be an absolute https address, so nothing was done.";
  try {
    decryptSecret(encryptSecret("check", deps.encryptionKey), deps.encryptionKey);
  } catch {
    return "APP_ENCRYPTION_KEY cannot encrypt, so nothing was done.";
  }
  return undefined;
}

export async function addAndRegisterPoolNumber(
  pool: pg.Pool,
  input: { e164: string; numberType: string; twilioNumberSid?: string; confirmed: boolean },
  deps: RegistrationDeps,
): Promise<Outcome> {
  if (!input.confirmed) return fail("Tick the confirmation box to register the number with xAI.");
  const checked = checkPoolNumber(input.e164, input.numberType);
  if (!checked.ok) return checked;
  const { e164, numberType } = checked;
  const missing = setupError(deps);
  if (missing) return fail(missing);
  return withNumber(pool, e164, async () => {
    const existing = await pool.query<{ state: string }>("select state from number_pool where e164 = $1", [e164]);
    if (existing.rows[0]) {
      return fail(
        existing.rows[0].state === "pending_registration"
          ? `${e164} is already in the pool, waiting for xAI registration. Use Retry or Complete manually on its row.`
          : `${e164} is already in the pool. See its row in the Number pool list.`,
      );
    }
    const used = await pool.query("select 1 from client_numbers where e164 = $1 and status = 'active'", [e164]);
    if (used.rows.length > 0) return fail(`${e164} is active for a school but is not in the pool. Nothing was changed.`);
    const inserted = await pool.query<{ id: string }>(
      `insert into number_pool (e164, number_type, twilio_number_sid, state) values ($1, $2, $3, 'pending_registration')
       on conflict (e164) do nothing returning id`,
      [e164, numberType, input.twilioNumberSid?.trim() || null],
    );
    if (!inserted.rows[0]) return fail(`${e164} is already in the pool. See its row in the Number pool list.`);
    return register(pool, { id: inserted.rows[0].id, e164, state: "pending_registration", registration_cleanup_xai_id: null }, deps);
  });
}

export async function retryPoolRegistration(pool: pg.Pool, poolId: string, deps: RegistrationDeps): Promise<Outcome> {
  return withPendingRow(
    pool,
    poolId,
    async (row) => {
      const missing = setupError(deps);
      return missing ? fail(missing) : register(pool, row, deps);
    },
    // Already finished: nothing to do, and xAI is not called.
    { ok: true },
  );
}

/** Records why a row is still pending. The text is ours, never a service or database reply. */
async function pendingError(pool: pg.Pool, poolId: string, error: string): Promise<Outcome> {
  await pool.query("update number_pool set registration_error = $2 where id = $1", [poolId, error]).catch(() => undefined);
  return fail(error);
}

async function register(pool: pg.Pool, row: Row, deps: RegistrationDeps): Promise<Outcome> {
  const xai = createPoolXaiClient(deps);
  const stuck = await cleanUp(pool, row, deps);
  if (stuck) return pendingError(pool, row.id, stuck);

  let listed;
  try {
    listed = await xai.list();
  } catch {
    return pendingError(pool, row.id, "The numbers registered with xAI could not be listed, so nothing was created.");
  }
  if (listed.some((number) => toE164(number.e164) === row.e164)) {
    return pendingError(
      pool,
      row.id,
      "This number is already registered with xAI. Nothing was changed. If an earlier attempt here made it, delete only that registration in xAI, then retry.",
    );
  }

  const name = `AI Call Assist pool ${row.e164}`;
  let made;
  try {
    made = await xai.create({ e164: row.e164, name, webhookUrl: `${deps.publicBaseUrl}/webhooks/xai/pool/${row.id}` });
  } catch (err) {
    const status = err instanceof ServiceError ? err.status : undefined;
    return pendingError(
      pool,
      row.id,
      status && status >= 400 && status < 500
        ? `xAI refused the registration (status ${status}).`
        : "The result is unknown: xAI may have created the registration. Retry checks xAI again first.",
    );
  }

  const sameNumber = made.e164 ? toE164(made.e164) === row.e164 : undefined;
  if (sameNumber === false) {
    return pendingError(pool, row.id, "xAI replied with a different number. Nothing was deleted. Check the registration in xAI.");
  }
  // Only an ID this attempt created is ever removed.
  const ours = made.id && !listed.some((number) => number.id === made.id) ? made.id : undefined;
  if (!made.id || !made.secret) {
    if (ours && sameNumber) await removeCreated(pool, row, ours, deps);
    return pendingError(pool, row.id, "xAI replied without an ID and signing secret, so the number is not ready.");
  }

  let secret = "";
  try {
    secret = encryptSecret(made.secret, deps.encryptionKey);
    await makeAvailable(pool, row.id, made.id, secret, false);
    return { ok: true };
  } catch {
    // The commit may have happened even though it reported a failure.
    let saved;
    try {
      saved = (
        await pool.query<{ xai_phone_id: string | null; xai_webhook_secret_enc: string | null }>(
          "select xai_phone_id, xai_webhook_secret_enc from number_pool where id = $1",
          [row.id],
        )
      ).rows[0];
    } catch {
      return fail("The database could not be read, so the result is unknown. Nothing was deleted. Reload admin and check the row.");
    }
    if (saved && saved.xai_phone_id === made.id && saved.xai_webhook_secret_enc === secret) return { ok: true };
    if (ours) await removeCreated(pool, row, ours, deps);
    return pendingError(pool, row.id, "The registration could not be saved, so the number is not ready.");
  }
}

/** The row becomes available only here, with both registration values, and with its audit entry. */
async function makeAvailable(pool: pg.Pool, poolId: string, xaiId: string, secret: string, manual: boolean): Promise<void> {
  await withTransaction(pool, async (db) => {
    const updated = await db.query(
      `update number_pool set xai_phone_id = $2, xai_webhook_secret_enc = $3, registration_error = null,
              state = 'available', pooled_at = now()
       where id = $1 and state = 'pending_registration'`,
      [poolId, xaiId, secret],
    );
    if (updated.rowCount !== 1) throw new Error("The pool row is no longer pending");
    await db.query(`insert into audit_log (actor, action, meta) values ('grant', 'pool_number_added', $1::jsonb)`, [
      JSON.stringify({ pool_id: poolId, manual }),
    ]);
  });
}

async function removeCreated(pool: pg.Pool, row: Row, xaiId: string, deps: RegistrationDeps): Promise<void> {
  try {
    await createPoolXaiClient(deps).remove(xaiId);
  } catch {
    try {
      await pool.query("update number_pool set registration_cleanup_xai_id = $2 where id = $1", [row.id, xaiId]);
    } catch {
      console.error(`[pool registration] cleanup not recorded pool=${row.id} xai=${xaiId}`);
    }
  }
}

/** Removes a registration an earlier attempt made and could not delete. Returns why it could not. */
async function cleanUp(pool: pg.Pool, row: Row, deps: RegistrationDeps): Promise<string | undefined> {
  const id = row.registration_cleanup_xai_id;
  if (!id) return undefined;
  const xai = createPoolXaiClient(deps);
  try {
    const found = (await xai.list()).find((number) => number.id === id);
    if (found && toE164(found.e164) !== row.e164) {
      return `The registration ${id} left by an earlier attempt is now for another number, so it was not deleted. Check it in xAI.`;
    }
    if (found) await xai.remove(id);
  } catch {
    return `The registration ${id} left by an earlier attempt could not be removed. Try again.`;
  }
  await pool.query("update number_pool set registration_cleanup_xai_id = null where id = $1", [row.id]);
  return undefined;
}

/** For a registration Grant made or already holds in xAI. Nothing is created there. */
export async function completePoolRegistration(
  pool: pg.Pool,
  input: { poolId: string; xaiPhoneId: string; webhookSecret: string; confirmed: boolean },
  deps: RegistrationDeps,
): Promise<Outcome> {
  const xaiId = input.xaiPhoneId.trim();
  const secret = input.webhookSecret.trim();
  if (!xaiId || !secret) return fail("Enter both the xAI phone ID and the webhook secret.");
  if (!input.confirmed) return fail("Confirm that the xAI registration points to this row's webhook URL.");
  return withPendingRow(
    pool,
    input.poolId,
    async (row) => {
      if (row.registration_cleanup_xai_id === xaiId) {
        return fail("That ID is the one an earlier attempt still has to remove. Use Retry instead.");
      }
      const stuck = row.registration_cleanup_xai_id ? (setupError(deps) ?? (await cleanUp(pool, row, deps))) : undefined;
      if (stuck) return pendingError(pool, row.id, stuck);
      await makeAvailable(pool, row.id, xaiId, encryptSecret(secret, deps.encryptionKey), true);
      return { ok: true };
    },
    fail("That number is no longer waiting for registration."),
  );
}

/** Database only: nothing is released on Twilio or deleted in xAI. */
export async function discardPendingNumber(pool: pg.Pool, poolId: string): Promise<Outcome> {
  return withPendingRow(
    pool,
    poolId,
    async (row) => {
      if (row.registration_cleanup_xai_id) return fail("An xAI registration still has to be removed. Retry first.");
      await withTransaction(pool, async (db) => {
        await db.query("delete from number_pool where id = $1", [row.id]);
        await db.query(`insert into audit_log (actor, action, meta) values ('grant', 'pool_number_discarded', $1::jsonb)`, [
          JSON.stringify({ pool_id: row.id, e164: row.e164 }),
        ]);
      });
      return { ok: true };
    },
    fail("Only a number waiting for registration can be discarded."),
  );
}
