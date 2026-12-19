import type pg from "pg";
import { transitionClient } from "../clients/state.js";
import { receptionistConfig } from "../config.js";
import { encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";

export type NumberKind = "local" | "mobile";

export type NumberProvider = {
  checkBundle(sid: string): Promise<{ status: string }>;
  search(kind: NumberKind, areaCode?: string): Promise<{ e164: string } | undefined>;
  buy(input: { e164: string; bundleSid: string; addressSid?: string; friendlyName: string }): Promise<{ sid: string }>;
  createTrunk(input: { name: string; e164: string; numberSid: string }): Promise<{ sid: string }>;
};

export type PhoneRegistrar = {
  register(input: { e164: string; name: string; webhookUrl: string }): Promise<{ id: string; secret: string }>;
  remove(id: string): Promise<void>;
};

export type ProvisioningMail = { to: string; subject: string; text: string };

export type ProvisioningDeps = {
  config?: typeof receptionistConfig;
  encryptionKey: Buffer;
  provider?: NumberProvider;
  registrar?: PhoneRegistrar;
  now?: () => Date;
  sendMail?: (message: ProvisioningMail) => Promise<void>;
};

const LIVE_DSS_NUMBER = "+442081941993";

export function dryRunProvider(now: () => Date = () => new Date()): NumberProvider {
  let n = 0;
  return {
    async checkBundle() {
      return { status: "twilio-approved" };
    },
    async search(kind, areaCode) {
      n += 1;
      if (kind === "local") return { e164: `+44${(areaCode ?? "01737").replace(/^0/, "")}${String(n).padStart(6, "0")}` };
      return { e164: `+4477009${String(10000 + n).slice(-5)}` };
    },
    async buy(input) {
      return { sid: `PN-dry-${input.e164.replace(/\D/g, "").slice(-6)}` };
    },
    async createTrunk(input) {
      return { sid: `TK-dry-${input.numberSid.slice(-8)}-${now().getTime()}` };
    },
  };
}

export function dryRunRegistrar(): PhoneRegistrar {
  return {
    async register(input) {
      return { id: `phone-dry-${input.e164.replace(/\D/g, "").slice(-6)}`, secret: "dry-run-webhook-secret" };
    },
    async remove() {},
  };
}

export async function runProvisioning(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  const config = deps.config ?? receptionistConfig;
  const now = deps.now ?? (() => new Date());
  const client = await loadClient(pool, clientId);
  if (!client || client.status === "testing" || client.status === "active" || client.status === "provisioning_blocked") return;
  if (client.status === "details_submitted") {
    await transitionClient(pool, { clientId, to: "provisioning", actor: "system:provisioning" });
  }

  const provider = deps.provider ?? (config.provisioningDryRun ? dryRunProvider(now) : undefined);
  const registrar = deps.registrar ?? dryRunRegistrar();
  if (!provider) {
    await block(pool, deps, clientId, "Live number purchase is not connected. No number was bought.");
    return;
  }

  const bundle = await provider.checkBundle("dry-run-bundle");
  await markStep(pool, clientId, "check_bundle", bundle.status === "twilio-approved" ? "done" : "failed", bundle.status);
  if (bundle.status !== "twilio-approved") {
    await block(pool, deps, clientId, "The regulatory bundle is not approved, so provisioning stopped.");
    return;
  }

  const current = await activeNumber(pool, clientId);
  let e164 = current?.e164;
  let numberSid = current?.sid ?? null;
  let trunkSid = current?.trunk ?? null;

  if (!e164) {
    const taken = await takePoolNumber(pool, clientId);
    await markStep(pool, clientId, "take_from_pool", "done", taken?.e164 ?? "none available");
    e164 = taken?.e164;
    numberSid = taken?.numberSid ?? null;
    trunkSid = taken?.trunkSid ?? null;
  }

  if (!e164) {
    if (!config.provisioningDryRun) {
      await block(pool, deps, clientId, "The number pool is empty and live purchasing is not connected. No number was bought.");
      return;
    }
    const bought = await buyDryRun(pool, clientId, provider, config, now());
    if (!bought) return;
    e164 = bought.e164;
    numberSid = bought.sid;
  }

  if (!trunkSid && numberSid) {
    const trunk = await provider.createTrunk({ name: `amber-${clientId.slice(0, 8)}`, e164, numberSid });
    trunkSid = trunk.sid;
    await pool.query(
      `update client_numbers set twilio_trunk_sid = $2 where client_id = $1 and status = 'active'`,
      [clientId, trunkSid],
    );
    await pool.query(`update number_pool set twilio_trunk_sid = $2 where e164 = $1`, [e164, trunkSid]);
    await markStep(pool, clientId, "create_trunk", "done", trunkSid);
  } else {
    await markStep(pool, clientId, "create_trunk", "skipped", trunkSid ?? "");
  }

  const webhook = `${config.publicBaseUrl}/webhooks/xai/incoming/${clientId}`;
  const registered = await registrar.register({ e164, name: client.school_name || "driving school", webhookUrl: webhook });
  try {
    const secret = encryptSecret(registered.secret, deps.encryptionKey);
    await withTransaction(pool, async (db) => {
      await db.query(
        `update client_numbers set xai_phone_id = $2, xai_webhook_secret_enc = $3 where client_id = $1 and status = 'active'`,
        [clientId, registered.id, secret],
      );
      await db.query(`update number_pool set xai_phone_id = $2 where e164 = $1`, [e164, registered.id]);
      await db.query(
        `insert into provisioning_steps (client_id, step, status, external_id, updated_at)
         values ($1, 'register_xai', 'done', $2, now())
         on conflict (client_id, step) do update set status = 'done', external_id = excluded.external_id, error = null, updated_at = now()`,
        [clientId, registered.id],
      );
    });
  } catch (err) {
    await registrar.remove(registered.id);
    throw err;
  }
  await transitionClient(pool, { clientId, to: "testing", actor: "system:provisioning" });
}

async function buyDryRun(
  pool: pg.Pool,
  clientId: string,
  provider: NumberProvider,
  config: typeof receptionistConfig,
  now: Date,
): Promise<{ e164: string; sid: string } | undefined> {
  const boughtToday = await pool.query<{ n: string }>(
    `select count(*)::text as n from audit_log where action = 'number_purchased' and at >= date_trunc('day', $1::timestamptz)`,
    [now.toISOString()],
  );
  if (Number(boughtToday.rows[0]?.n ?? 0) >= config.maxNumberPurchasesPerDay) {
    await transitionClient(pool, { clientId, to: "provisioning_blocked", actor: "system:provisioning", meta: { reason: "daily purchase cap" } });
    await markStep(pool, clientId, "buy_number", "failed", "daily cap");
    return undefined;
  }
  let found: { e164: string } | undefined;
  for (const code of config.localAreaCodes) {
    const candidate = await provider.search("local", code);
    if (candidate && candidate.e164 !== LIVE_DSS_NUMBER) {
      found = candidate;
      break;
    }
  }
  if (!found && config.numberFallbackType === "mobile") {
    const candidate = await provider.search("mobile");
    if (candidate && candidate.e164 !== LIVE_DSS_NUMBER) found = candidate;
  }
  if (!found) {
    await transitionClient(pool, { clientId, to: "provisioning_blocked", actor: "system:provisioning", meta: { reason: "no number" } });
    return undefined;
  }
  await markStep(pool, clientId, "find_number", "done", found.e164);
  const bought = await provider.buy({
    e164: found.e164,
    bundleSid: "dry-run-bundle",
    friendlyName: `amber-${clientId.slice(0, 8)}`,
  });
  const kind = found.e164.startsWith("+447") ? "mobile" : "local";
  await withTransaction(pool, async (db) => {
    const poolRow = await db.query<{ id: string }>(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
       values ($1, $2, $3, 'dry-run-bundle', 'assigned', $4) returning id`,
      [found.e164, kind, bought.sid, clientId],
    );
    await db.query(
      `insert into client_numbers (client_id, pool_id, e164, number_type, twilio_number_sid, twilio_bundle_sid, from_pool, status)
       values ($1, $2, $3, $4, $5, 'dry-run-bundle', false, 'active')`,
      [clientId, poolRow.rows[0]?.id, found.e164, kind, bought.sid],
    );
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system:provisioning', 'number_purchased', $1, $2::jsonb)`,
      [clientId, JSON.stringify({ e164: found.e164, dry_run: true })],
    );
  });
  await markStep(pool, clientId, "buy_number", "done", found.e164);
  return { e164: found.e164, sid: bought.sid };
}

export async function takePoolNumber(
  pool: pg.Pool,
  clientId: string,
): Promise<{ e164: string; numberSid: string; trunkSid: string | null } | undefined> {
  return withTransaction(pool, async (db) => {
    const row = await db.query<{ id: string; e164: string; number_type: string; twilio_number_sid: string; twilio_trunk_sid: string | null }>(
      `select id, e164, number_type, twilio_number_sid, twilio_trunk_sid from number_pool
        where state = 'available' and e164 <> $1
        order by case when number_type = 'local' then 0 else 1 end, created_at
        limit 1
        for update skip locked`,
      [LIVE_DSS_NUMBER],
    );
    const number = row.rows[0];
    if (!number) return undefined;
    await db.query(
      `update number_pool set state = 'assigned', last_client_id = $2, held_until = null where id = $1`,
      [number.id, clientId],
    );
    const existing = await db.query<{ id: string }>(`select id from client_numbers where e164 = $1`, [number.e164]);
    if (existing.rows[0]) {
      await db.query(
        `update client_numbers set client_id = $2, status = 'active', released_at = null, from_pool = true, pool_id = $3
         where e164 = $1`,
        [number.e164, clientId, number.id],
      );
    } else {
      await db.query(
        `insert into client_numbers (client_id, pool_id, e164, number_type, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, from_pool, status)
         values ($1, $2, $3, $4, $5, 'dry-run-bundle', $6, true, 'active')`,
        [clientId, number.id, number.e164, number.number_type, number.twilio_number_sid, number.twilio_trunk_sid],
      );
    }
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system:provisioning', 'number_taken', $1, $2::jsonb)`,
      [clientId, JSON.stringify({ e164: number.e164 })],
    );
    return { e164: number.e164, numberSid: number.twilio_number_sid, trunkSid: number.twilio_trunk_sid };
  });
}

export async function returnNumberToPool(pool: pg.Pool, clientId: string, state: "available" | "held" | "quarantine" = "available"): Promise<void> {
  await withTransaction(pool, async (db) => {
    await db.query(
      `update client_numbers set status = 'released', released_at = now() where client_id = $1 and status = 'active'`,
      [clientId],
    );
    await db.query(
      `update number_pool set state = $2, held_until = null, pooled_at = now() where last_client_id = $1 and state = 'assigned'`,
      [clientId, state],
    );
  });
}

async function activeNumber(pool: pg.Pool, clientId: string): Promise<{ e164: string; sid: string; trunk: string | null } | undefined> {
  const result = await pool.query<{ e164: string; twilio_number_sid: string; twilio_trunk_sid: string | null }>(
    `select e164, twilio_number_sid, twilio_trunk_sid from client_numbers where client_id = $1 and status = 'active' limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return { e164: row.e164, sid: row.twilio_number_sid, trunk: row.twilio_trunk_sid };
}

async function loadClient(pool: pg.Pool, clientId: string): Promise<{ status: string; school_name: string | null } | undefined> {
  const result = await pool.query<{ status: string; school_name: string | null }>(
    `select status, school_name from clients where id = $1`,
    [clientId],
  );
  return result.rows[0];
}

async function markStep(pool: pg.Pool, clientId: string, step: string, status: string, detail: string): Promise<void> {
  await pool.query(
    `insert into provisioning_steps (client_id, step, status, external_id, error, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (client_id, step) do update set status = excluded.status, external_id = excluded.external_id, error = excluded.error, updated_at = now()`,
    [clientId, step, status, status === "done" || status === "skipped" ? detail : null, status === "failed" ? detail : null],
  );
}

async function block(pool: pg.Pool, deps: ProvisioningDeps, clientId: string, text: string): Promise<void> {
  await transitionClient(pool, { clientId, to: "provisioning_blocked", actor: "system:provisioning", meta: { reason: text } });
  const to = (deps.config ?? receptionistConfig).adminEmail;
  if (to && deps.sendMail) await deps.sendMail({ to, subject: `Provisioning stopped for ${clientId}`, text });
}
