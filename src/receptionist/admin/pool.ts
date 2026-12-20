import type pg from "pg";
import { toE164 } from "../../caller-number.js";
import { encryptSecret } from "../db/crypto.js";
import { isReservedLiveNumber } from "../provisioning/live-number.js";

export type PoolListRow = {
  id: string;
  e164: string;
  number_type: string;
  state: string;
  held_until: Date | null;
  school_name: string | null;
  pre_wired: boolean;
};

export async function listPoolNumbers(pool: pg.Pool): Promise<PoolListRow[]> {
  const rows = await pool.query<PoolListRow>(
    `select p.id, p.e164, p.number_type, p.state, p.held_until, c.school_name,
            (p.xai_webhook_secret_enc is not null) as pre_wired
     from number_pool p
     left join clients c on c.id = p.last_client_id
     order by p.created_at, p.e164`,
  );
  return rows.rows;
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
  const e164 = toE164(input.e164);
  if (!e164 || !e164.startsWith("+44")) return { ok: false, error: "Enter a UK number in E.164 form, starting with +44." };
  if (isReservedLiveNumber(e164)) return { ok: false, error: "That number is already used by a live receptionist." };
  const numberType = input.numberType === "mobile" ? "mobile" : input.numberType === "local" ? "local" : "";
  if (!numberType) return { ok: false, error: "Choose local or mobile." };
  const secret = input.webhookSecret.trim();
  if (!secret) return { ok: false, error: "Enter the xAI webhook secret." };
  const existing = await pool.query("select 1 from number_pool where e164 = $1", [e164]);
  if ((existing.rowCount ?? 0) > 0) return { ok: false, error: "That number is already in the pool." };
  const inserted = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, xai_phone_id, xai_webhook_secret_enc, state, pooled_at)
     values ($1, $2, $3, $4, $5, $6, 'available', now())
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
    `update number_pool set xai_webhook_secret_enc = $2 where id = $1`,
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
  await pool.query(
    `update number_pool set state = 'available', held_until = null, pooled_at = now() where id = $1`,
    [poolId],
  );
  return { ok: true };
}
