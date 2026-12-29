import type pg from "pg";
import { toE164 } from "../../caller-number.js";
import { encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";
import { isReservedLiveNumber, refuseLiveNumber } from "../provisioning/live-number.js";
import { ServiceError } from "../provisioning/request.js";
import type { PhoneRegistrar } from "../provisioning/run.js";
import type { TwilioProvider } from "../provisioning/twilio.js";

export type PoolListRow = {
  id: string;
  e164: string;
  number_type: string;
  state: string;
  held_until: Date | null;
  school_name: string | null;
  pre_wired: boolean;
  twilio_number_sid: string | null;
  from_pool: boolean;
  registration_error: string | null;
  cleanup_outstanding: boolean;
};

export async function listPoolNumbers(pool: pg.Pool): Promise<PoolListRow[]> {
  const rows = await pool.query<PoolListRow>(
    `select p.id, p.e164, p.number_type, p.state, p.held_until, c.school_name,
            (p.xai_webhook_secret_enc is not null) as pre_wired,
            p.twilio_number_sid, p.registration_error,
            (p.registration_cleanup_xai_id is not null) as cleanup_outstanding,
            exists (
              select 1 from client_numbers n
              where n.from_pool = true and (n.pool_id = p.id or n.e164 = p.e164)
            ) as from_pool
     from number_pool p
     left join clients c on c.id = p.last_client_id
     order by p.created_at, p.e164`,
  );
  return rows.rows;
}

export function canRetirePoolNumber(row: PoolListRow): boolean {
  return (
    !isReservedLiveNumber(row.e164) &&
    !row.pre_wired &&
    !row.from_pool &&
    (row.state === "available" || row.state === "quarantine") &&
    Boolean(row.twilio_number_sid)
  );
}

type PoolRetireRow = {
  id: string;
  e164: string;
  state: string;
  twilio_number_sid: string | null;
  twilio_trunk_sid: string | null;
  xai_phone_id: string | null;
  pre_wired: boolean;
  from_pool: boolean;
};

export async function retirePoolNumber(
  pool: pg.Pool,
  input: {
    poolId: string;
    confirm: string;
    dryRun: boolean;
    provider?: Pick<TwilioProvider, "releaseNumber">;
    registrar?: Pick<PhoneRegistrar, "remove">;
    missing?: string[];
  },
): Promise<{ ok: true; dryRun: boolean; alreadyRetired: boolean } | { ok: false; error: string }> {
  const found = await pool.query<PoolRetireRow>(
    `select p.id, p.e164, p.state, p.twilio_number_sid, p.twilio_trunk_sid, p.xai_phone_id,
            (p.xai_webhook_secret_enc is not null) as pre_wired,
            exists (
              select 1 from client_numbers n
              where n.from_pool = true and (n.pool_id = p.id or n.e164 = p.e164)
            ) as from_pool
     from number_pool p
     where p.id = $1`,
    [input.poolId],
  );
  const row = found.rows[0];
  if (!row) return { ok: false, error: "That pool number was not found." };
  if (input.confirm.trim() !== row.e164) {
    return { ok: false, error: "Type the number exactly, in E.164 form, to confirm retiring it." };
  }
  if (row.state === "retired") return { ok: true, dryRun: input.dryRun, alreadyRetired: true };

  const refusal = retireRefusal(row);
  if (refusal) return { ok: false, error: refusal };

  if (!input.dryRun) {
    if ((input.missing ?? []).length > 0 || !input.provider?.releaseNumber) {
      const missing = (input.missing ?? []).length > 0 ? ` Missing: ${input.missing!.join(", ")}.` : "";
      const error = `The number could not be released to Twilio.${missing}`.trim();
      await auditRetireFailure(pool, row, error);
      return { ok: false, error };
    }
    if (row.xai_phone_id && !input.registrar) {
      const error = "The number could not be released to Twilio. Missing: XAI_API_KEY.";
      await auditRetireFailure(pool, row, error);
      return { ok: false, error };
    }
    try {
      refuseLiveNumber(row.e164);
      if (row.xai_phone_id && input.registrar) {
        try {
          await input.registrar.remove(row.xai_phone_id);
        } catch (err) {
          if (!(err instanceof ServiceError && err.status === 404)) throw err;
        }
      }
      await input.provider.releaseNumber({
        e164: row.e164,
        numberSid: row.twilio_number_sid as string,
        trunkSid: row.twilio_trunk_sid,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message.slice(0, 300) : "The number could not be released to Twilio.";
      await auditRetireFailure(pool, row, error);
      return { ok: false, error };
    }
  }

  await withTransaction(pool, async (db) => {
    await db.query(`update number_pool set state = 'retired', held_until = null where id = $1 and state <> 'retired'`, [row.id]);
    await db.query(
      `update client_numbers set released_at = coalesce(released_at, now())
       where released_at is null and (pool_id = $1 or e164 = $2)`,
      [row.id, row.e164],
    );
    await db.query(`insert into audit_log (actor, action, meta) values ('grant', 'pool_number_retired', $1::jsonb)`, [
      JSON.stringify({ pool_id: row.id, e164: row.e164, dry_run: input.dryRun }),
    ]);
  });
  return { ok: true, dryRun: input.dryRun, alreadyRetired: false };
}

function retireRefusal(row: PoolRetireRow): string | undefined {
  if (isReservedLiveNumber(row.e164)) return "That number is reserved for a live receptionist and cannot be retired.";
  if (row.pre_wired) return "That number is pre-wired and cannot be released to Twilio.";
  if (row.from_pool) return "That number came from the pool and is recycled, not released to Twilio.";
  if (row.state === "assigned" || row.state === "held") {
    return "That number is assigned or held and cannot be retired.";
  }
  if (row.state !== "available" && row.state !== "quarantine") {
    return "That number cannot be retired in its current state.";
  }
  if (!row.twilio_number_sid) return "That number has no Twilio number SID, so it cannot be released.";
  return undefined;
}

async function auditRetireFailure(pool: pg.Pool, row: PoolRetireRow, error: string): Promise<void> {
  await pool.query(`insert into audit_log (actor, action, meta) values ('grant', 'pool_number_retire_failed', $1::jsonb)`, [
    JSON.stringify({ pool_id: row.id, e164: row.e164, error }),
  ]);
}

/** The checks every way of adding a number shares. */
export function checkPoolNumber(
  number: string,
  type: string,
): { ok: true; e164: string; numberType: "local" | "mobile" } | { ok: false; error: string } {
  const e164 = toE164(number);
  if (!e164 || !e164.startsWith("+44")) return { ok: false, error: "Enter a UK number in E.164 form, starting with +44." };
  if (isReservedLiveNumber(e164)) return { ok: false, error: "That number is already used by a live receptionist." };
  if (type !== "local" && type !== "mobile") return { ok: false, error: "Choose local or mobile." };
  return { ok: true, e164, numberType: type };
}

export async function addPoolNumber(
  pool: pg.Pool,
  input: {
    e164: string;
    numberType: string;
    twilioNumberSid?: string;
    xaiPhoneId?: string;
    webhookSecret: string;
    encryptionKey: Buffer;
  },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const checked = checkPoolNumber(input.e164, input.numberType);
  if (!checked.ok) return checked;
  const { e164, numberType } = checked;
  const secret = input.webhookSecret.trim();
  if (!secret) return { ok: false, error: "Enter the xAI webhook secret." };
  const existing = await pool.query("select 1 from number_pool where e164 = $1", [e164]);
  if ((existing.rowCount ?? 0) > 0) return { ok: false, error: "That number is already in the pool." };
  const inserted = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, xai_phone_id, xai_webhook_secret_enc, state, pooled_at)
     values ($1, $2, $3, $4, $5, $6, 'available', now())
     on conflict (e164) do nothing
     returning id`,
    [
      e164,
      numberType,
      input.twilioNumberSid?.trim() || null,
      null,
      input.xaiPhoneId?.trim() || null,
      encryptSecret(secret, input.encryptionKey),
    ],
  );
  if (!inserted.rows[0]) return { ok: false, error: "That number is already in the pool." };
  return { ok: true, id: inserted.rows[0].id };
}

export async function updatePoolSecret(
  pool: pg.Pool,
  poolId: string,
  webhookSecret: string,
  encryptionKey: Buffer,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const secret = webhookSecret.trim();
  if (!secret) return { ok: false, error: "Enter the xAI webhook secret." };
  const encrypted = encryptSecret(secret, encryptionKey);
  const updated = await pool.query(
    `update number_pool set xai_webhook_secret_enc = $2 where id = $1 and state <> 'pending_registration'`,
    [poolId, encrypted],
  );
  if ((updated.rowCount ?? 0) === 0) return { ok: false, error: "That pool number was not found." };
  await pool.query(
    `update client_numbers set xai_webhook_secret_enc = $2 where pool_id = $1 and status = 'active'`,
    [poolId, encrypted],
  );
  return { ok: true };
}

export async function markPoolAvailable(
  pool: pg.Pool,
  poolId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const found = await pool.query<{ state: string }>("select state from number_pool where id = $1", [poolId]);
  const row = found.rows[0];
  if (!row) return { ok: false, error: "That pool number was not found." };
  if (row.state === "assigned") return { ok: false, error: "That number is assigned to a school." };
  if (row.state === "pending_registration") return { ok: false, error: "That number is waiting for xAI registration." };
  await pool.query(
    `update number_pool set state = 'available', held_until = null, pooled_at = now() where id = $1`,
    [poolId],
  );
  return { ok: true };
}
