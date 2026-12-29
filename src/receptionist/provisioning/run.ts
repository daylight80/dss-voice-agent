import type pg from "pg";
import { transitionClient } from "../clients/state.js";
import { receptionistConfig } from "../config.js";
import { encryptSecret } from "../db/crypto.js";
import { withTransaction } from "../db/pool.js";
import { LIVE_DSS_NUMBER, LIVE_FORMULA_JON_NUMBER } from "./live-number.js";
import { heldBackFromLive, startedMode } from "./mode.js";
import type { HttpDeps } from "./request.js";
import { createTwilioProvider } from "./twilio.js";
import { createXaiRegistrar } from "./xai.js";

export type NumberKind = "local" | "mobile";

export type NumberProvider = {
  checkBundle(sid: string): Promise<{ status: string }>;
  /**
   * A number this account already holds under the name, so a lost purchase reply is not paid for twice.
   * `known` lists numbers Amber already has on record: they are earlier purchases, not a lost reply.
   */
  findOwned?(friendlyName: string, known?: ReadonlySet<string>): Promise<{ sid: string; e164: string } | undefined>;
  owns?(numberSid: string): Promise<boolean>;
  search(kind: NumberKind, areaCode?: string): Promise<{ e164: string } | undefined>;
  buy(input: { e164: string; bundleSid: string; addressSid?: string; friendlyName: string }): Promise<{ sid: string }>;
  createTrunk(input: { name: string; e164: string; numberSid: string }): Promise<{ sid: string }>;
};

export type PhoneRegistrar = {
  register(input: { e164: string; name: string; webhookUrl: string }): Promise<{ id: string; secret: string }>;
  remove(id: string): Promise<void>;
};

export type ProvisioningMail = { to: string; subject: string; text: string };

export type ProvisioningDeps = HttpDeps & {
  config?: typeof receptionistConfig;
  encryptionKey: Buffer;
  provider?: NumberProvider;
  registrar?: PhoneRegistrar;
  now?: () => Date;
  sendMail?: (message: ProvisioningMail) => Promise<void>;
};

/** Marks numbers made up by the dry run. A live run never uses them. */
const DRY_BUNDLE = "dry-run-bundle";

type Bundles = { local?: string; mobile?: string };

/** The services to use, or the names of the settings a live run is missing. */
export function liveServices(deps: ProvisioningDeps): { provider?: NumberProvider; registrar?: PhoneRegistrar; missing: string[] } {
  const config = deps.config ?? receptionistConfig;
  if (config.provisioningDryRun) {
    return {
      provider: deps.provider ?? dryRunProvider(deps.now),
      registrar: deps.registrar ?? dryRunRegistrar(),
      missing: [],
    };
  }
  const xaiKey = process.env.XAI_API_KEY?.trim() ?? "";
  const missing = [
    ["TWILIO_ACCOUNT_SID", config.twilioAccountSid],
    ["TWILIO_API_KEY_SID", config.twilioApiKeySid],
    ["TWILIO_API_KEY_SECRET", config.twilioApiKeySecret],
    ["XAI_API_KEY", xaiKey],
    ["PUBLIC_BASE_URL", config.publicBaseUrl],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { missing };
  const http = { fetchImpl: deps.fetchImpl, sleep: deps.sleep };
  return {
    provider:
      deps.provider ??
      createTwilioProvider({
        ...http,
        accountSid: config.twilioAccountSid,
        keySid: config.twilioApiKeySid,
        keySecret: config.twilioApiKeySecret,
      }),
    registrar: deps.registrar ?? createXaiRegistrar({ ...http, apiKey: xaiKey }),
    missing: [],
  };
}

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

/** Runs or resumes provisioning. One run per client at a time; every step is safe to repeat. */
export async function runProvisioning(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  await withLock(pool, `provision:${clientId}`, false, async () => {
    const client = await loadClient(pool, clientId);
    if (!client || (client.status !== "details_submitted" && client.status !== "provisioning")) return;
    const config = deps.config ?? receptionistConfig;
    if (await heldBackFromLive(pool, clientId, config)) return;
    if ((await startedMode(pool, clientId)) === "fresh") {
      const mode = config.provisioningDryRun ? "dry_run" : "live";
      await pool.query("update clients set provisioning_mode = $2 where id = $1", [clientId, mode]);
    }
    if (client.status === "details_submitted") {
      await transitionClient(pool, { clientId, to: "provisioning", actor: "system:provisioning" });
    }
    await markStep(pool, clientId, "run", "running", "");
    try {
      await provision(pool, clientId, deps);
      await markStep(pool, clientId, "run", "done", "");
    } catch (err) {
      await pool.query(
        `update provisioning_steps set attempts = attempts + 1, error = $2, updated_at = now()
         where client_id = $1 and step = 'run'`,
        [clientId, err instanceof Error ? err.message.slice(0, 300) : "error"],
      );
      throw err;
    }
  });
}

async function provision(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  const config = deps.config ?? receptionistConfig;
  if (!config.provisioningDryRun) {
    await provisionFromPool(pool, clientId, deps);
    return;
  }
  const now = deps.now ?? (() => new Date());
  const { provider, registrar, missing } = liveServices(deps);
  if (!provider || !registrar) {
    await block(pool, deps, clientId, `Live provisioning is not set up. Missing: ${missing.join(", ")}. No number was bought.`);
    return;
  }

  // Before any step is written: a real number is never changed by a dry run.
  let current = await activeNumber(pool, clientId);
  if (current && !current.dryRun) {
    await block(pool, deps, clientId, "This client holds a real number, so the dry run stopped without changing it.");
    return;
  }

  const bundles = await approvedBundles(provider, config);
  await markStep(pool, clientId, "check_bundle", bundles.local || bundles.mobile ? "done" : "failed", "bundle check");
  if (!bundles.local && !bundles.mobile) {
    await block(pool, deps, clientId, "The regulatory bundle is not approved, so provisioning stopped.");
    return;
  }

  if (!current) {
    const taken = await takeUsableNumber(pool, clientId, provider, !config.provisioningDryRun);
    await markStep(pool, clientId, "take_from_pool", "done", taken?.e164 ?? "none available");
    if (!taken && !(await buyNumber(pool, clientId, provider, bundles, deps))) return;
    current = await activeNumber(pool, clientId);
    if (!current) throw new Error("No number was assigned");
  }
  const { e164, sid: numberSid } = current;

  if (!current.trunk) {
    const trunk = await provider.createTrunk({ name: `amber-client-${clientId}`, e164, numberSid });
    await pool.query(`update client_numbers set twilio_trunk_sid = $2 where client_id = $1 and status = 'active'`, [clientId, trunk.sid]);
    await pool.query(`update number_pool set twilio_trunk_sid = $2 where e164 = $1`, [e164, trunk.sid]);
    await markStep(pool, clientId, "create_trunk", "done", trunk.sid);
  } else {
    await markStep(pool, clientId, "create_trunk", "skipped", current.trunk);
  }

  if (!current.registered) {
    const webhook = `${config.publicBaseUrl}/webhooks/xai/incoming/${clientId}`;
    const registered = await registrar.register({ e164, name: `amber-${clientId}`, webhookUrl: webhook });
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
           values ($1, 'register_xai', 'done', $2, $3)
           on conflict (client_id, step) do update set status = 'done', external_id = excluded.external_id, error = null, updated_at = excluded.updated_at`,
          [clientId, registered.id, now()],
        );
      });
    } catch (err) {
      await registrar.remove(registered.id);
      throw err;
    }
  }
  await transitionClient(pool, { clientId, to: "testing", actor: "system:provisioning" });
}

/**
 * Live runs take a pre-wired pool number and never buy, create a trunk, or
 * re-register with xAI. Grant still approves the school before it answers.
 */
async function provisionFromPool(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  if ((await startedMode(pool, clientId)) !== "live") return;
  let current = await activeNumber(pool, clientId);
  if (current && current.dryRun) {
    await block(pool, deps, clientId, "This client holds a made-up dry-run number. Release it, then retry.");
    return;
  }

  if (!current) {
    const taken = await takePoolNumber(pool, clientId, { skipDryRun: true, preWiredOnly: true, copySecrets: true });
    await markStep(pool, clientId, "take_from_pool", taken ? "done" : "failed", taken?.e164 ?? "none available");
    if (!taken) {
      await block(pool, deps, clientId, "The number pool is empty. No number was bought.");
      return;
    }
    current = await activeNumber(pool, clientId);
    if (!current) throw new Error("No number was assigned");
  }

  if (!current.registered) {
    const copied = await copyPoolSecrets(pool, clientId);
    current = await activeNumber(pool, clientId);
    if (!copied || !current?.registered) {
      await block(pool, deps, clientId, "The pool number is not pre-wired. No number was bought.");
      return;
    }
  }

  await markStep(pool, clientId, "check_bundle", "skipped", "pre-wired pool number");
  await markStep(pool, clientId, "create_trunk", "skipped", current.trunk ?? "pre-wired");
  await markStep(pool, clientId, "register_xai", "skipped", "pre-wired pool webhook");
  await transitionClient(pool, { clientId, to: "testing", actor: "system:provisioning" });
}

async function copyPoolSecrets(pool: pg.Pool, clientId: string): Promise<boolean> {
  const result = await pool.query(
    `update client_numbers n
     set xai_phone_id = p.xai_phone_id,
         xai_webhook_secret_enc = p.xai_webhook_secret_enc,
         twilio_trunk_sid = coalesce(n.twilio_trunk_sid, p.twilio_trunk_sid)
     from number_pool p
     where n.client_id = $1 and n.status = 'active' and n.pool_id = p.id
       and p.xai_webhook_secret_enc is not null`,
    [clientId],
  );
  return (result.rowCount ?? 0) > 0;
}

async function approvedBundles(provider: NumberProvider, config: typeof receptionistConfig): Promise<Bundles> {
  if (config.provisioningDryRun) {
    const { status } = await provider.checkBundle(DRY_BUNDLE);
    return status === "twilio-approved" ? { local: DRY_BUNDLE, mobile: DRY_BUNDLE } : {};
  }
  const approved: Bundles = {};
  const wanted: Array<[keyof Bundles, string]> = [["local", config.twilioLocalBundleSid]];
  if (config.numberFallbackType === "mobile") wanted.push(["mobile", config.twilioMobileBundleSid]);
  for (const [kind, sid] of wanted) {
    if (sid && (await provider.checkBundle(sid)).status === "twilio-approved") approved[kind] = sid;
  }
  return approved;
}

/** Takes a pool number that is still on the account, retiring any that are not. */
async function takeUsableNumber(
  pool: pg.Pool,
  clientId: string,
  provider: NumberProvider,
  live: boolean,
): Promise<{ e164: string } | undefined> {
  for (;;) {
    const taken = await takePoolNumber(pool, clientId, { skipDryRun: live, dryRunOnly: !live });
    if (!taken || !live || !provider.owns || (await provider.owns(taken.numberSid))) return taken;
    await pool.query(`update number_pool set state = 'retired' where e164 = $1`, [taken.e164]);
    await pool.query(
      `update client_numbers set status = 'released', released_at = now() where client_id = $1 and e164 = $2`,
      [clientId, taken.e164],
    );
  }
}

async function buyNumber(
  pool: pg.Pool,
  clientId: string,
  provider: NumberProvider,
  bundles: Bundles,
  deps: ProvisioningDeps,
): Promise<boolean> {
  const config = deps.config ?? receptionistConfig;
  const now = deps.now?.() ?? new Date();
  const friendlyName = `amber-client-${clientId}`;
  // One purchase at a time across clients, so the daily cap cannot be raced.
  return (await withLock(pool, "number-purchase", true, async () => {
    // A school that returns later still has its old number on Twilio under the same name. If that number is
    // already on record it belongs to the pool or another school, so it is not a lost purchase.
    const known = new Set((await pool.query<{ e164: string }>("select e164 from number_pool")).rows.map((row) => row.e164));
    const earlier = await provider.findOwned?.(friendlyName, known);
    if (earlier) {
      const kind = earlier.e164.startsWith("+447") ? "mobile" : "local";
      await recordPurchase(pool, clientId, earlier, kind, bundles[kind] ?? "", config);
      return true;
    }

    const boughtToday = await pool.query<{ n: string }>(
      `select count(*)::text as n from audit_log where action = 'number_purchased' and at >= date_trunc('day', $1::timestamptz)`,
      [now.toISOString()],
    );
    if (Number(boughtToday.rows[0]?.n ?? 0) >= config.maxNumberPurchasesPerDay) {
      await markStep(pool, clientId, "buy_number", "failed", "daily cap");
      await block(pool, deps, clientId, "The daily number purchase cap was reached. No number was bought.");
      return false;
    }

    let found: { e164: string } | undefined;
    let kind: NumberKind = "local";
    for (const code of bundles.local ? config.localAreaCodes : []) {
      const candidate = await searchAssignableNumber(provider, "local", code, known, config.provisioningDryRun);
      if (candidate && candidate.e164 !== LIVE_DSS_NUMBER) {
        found = candidate;
        break;
      }
    }
    if (!found && bundles.mobile && config.numberFallbackType === "mobile") {
      const candidate = await searchAssignableNumber(provider, "mobile", undefined, known, config.provisioningDryRun);
      if (candidate && candidate.e164 !== LIVE_DSS_NUMBER) {
        found = candidate;
        kind = "mobile";
      }
    }
    if (!found) {
      await markStep(pool, clientId, "find_number", "failed", "no number");
      await block(pool, deps, clientId, "No suitable number was available. Nothing was bought.");
      return false;
    }
    await markStep(pool, clientId, "find_number", "done", found.e164);
    const bundleSid = bundles[kind] as string;
    const bought = await provider.buy({
      e164: found.e164,
      bundleSid,
      addressSid: config.provisioningDryRun ? undefined : config.twilioAddressSid || undefined,
      friendlyName,
    });
    await recordPurchase(pool, clientId, { e164: found.e164, sid: bought.sid }, kind, bundleSid, config);
    return true;
  })) as boolean;
}

/**
 * Live search stays a single Twilio lookup. Dry-run search is made up locally
 * and always starts at +441737000001, so a later sign-up must skip any E.164
 * already stored in number_pool.
 */
async function searchAssignableNumber(
  provider: NumberProvider,
  kind: NumberKind,
  areaCode: string | undefined,
  known: ReadonlySet<string>,
  dryRun: boolean,
): Promise<{ e164: string } | undefined> {
  if (!dryRun) return provider.search(kind, areaCode);
  const limit = known.size + 8;
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const candidate = await provider.search(kind, areaCode);
    if (!candidate) return undefined;
    if (candidate.e164 === LIVE_DSS_NUMBER) return candidate;
    if (!known.has(candidate.e164)) return candidate;
  }
  return undefined;
}

async function recordPurchase(
  pool: pg.Pool,
  clientId: string,
  number: { e164: string; sid: string },
  kind: NumberKind,
  bundleSid: string,
  config: typeof receptionistConfig,
): Promise<void> {
  await withTransaction(pool, async (db) => {
    const poolRow = await db.query<{ id: string }>(
      `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
       values ($1, $2, $3, $4, 'assigned', $5) returning id`,
      [number.e164, kind, number.sid, bundleSid, clientId],
    );
    await db.query(
      `insert into client_numbers (client_id, pool_id, e164, number_type, twilio_number_sid, twilio_bundle_sid, twilio_address_sid, from_pool, status)
       values ($1, $2, $3, $4, $5, $6, $7, false, 'active')`,
      [clientId, poolRow.rows[0]?.id, number.e164, kind, number.sid, bundleSid, config.twilioAddressSid || null],
    );
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system:provisioning', 'number_purchased', $1, $2::jsonb)`,
      [clientId, JSON.stringify({ e164: number.e164, dry_run: config.provisioningDryRun })],
    );
  });
  await markStep(pool, clientId, "buy_number", "done", number.e164);
}

const queues = new WeakMap<pg.Pool, Promise<unknown>>();

/**
 * A Postgres advisory lock held on its own connection for the length of fn.
 * The outer locks queue in this process, so waiting work never holds a
 * connection. `wait` is for the purchase lock taken inside one of them.
 */
export async function withLock<T>(pool: pg.Pool, name: string, wait: boolean, fn: () => Promise<T>): Promise<T | undefined> {
  if (wait) return locked(pool, name, wait, fn);
  const turn = (queues.get(pool) ?? Promise.resolve()).then(() => locked(pool, name, wait, fn));
  queues.set(pool, turn.catch(() => undefined));
  return turn;
}

export async function locked<T>(pool: pg.Pool, name: string, wait: boolean, fn: () => Promise<T>): Promise<T | undefined> {
  const db = await pool.connect();
  try {
    const key = "hashtext(current_schema() || ':' || $1)";
    if (wait) await db.query(`select pg_advisory_lock(${key})`, [name]);
    else {
      const got = await db.query<{ ok: boolean }>(`select pg_try_advisory_lock(${key}) as ok`, [name]);
      if (!got.rows[0]?.ok) return undefined;
    }
    try {
      return await fn();
    } finally {
      await db.query(`select pg_advisory_unlock(${key})`, [name]);
    }
  } finally {
    db.release();
  }
}

export async function takePoolNumber(
  pool: pg.Pool,
  clientId: string,
  options: { skipDryRun?: boolean; dryRunOnly?: boolean; preWiredOnly?: boolean; copySecrets?: boolean } = {},
): Promise<{ e164: string; numberSid: string; trunkSid: string | null } | undefined> {
  return withTransaction(pool, async (db) => {
    const row = await db.query<{
      id: string;
      e164: string;
      number_type: string;
      twilio_number_sid: string | null;
      twilio_bundle_sid: string | null;
      twilio_trunk_sid: string | null;
      xai_phone_id: string | null;
      xai_webhook_secret_enc: string | null;
    }>(
      `select id, e164, number_type, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, xai_phone_id, xai_webhook_secret_enc
        from number_pool
        where state = 'available' and e164 <> $1 and e164 <> $2
          and ($3::boolean is false or twilio_bundle_sid is distinct from 'dry-run-bundle')
          and ($4::boolean is false or xai_webhook_secret_enc is not null)
          and ($5::boolean is false or twilio_bundle_sid = 'dry-run-bundle')
          -- A made-up identifier on a row not marked as dry run fits neither mode.
          and (twilio_bundle_sid is not distinct from 'dry-run-bundle'
            or (coalesce(twilio_number_sid, '') not like 'PN-dry-%' and coalesce(xai_phone_id, '') not like 'phone-dry-%'))
        order by case when number_type = 'local' then 0 else 1 end, created_at
        limit 1
        for update skip locked`,
      [LIVE_DSS_NUMBER, LIVE_FORMULA_JON_NUMBER, Boolean(options.skipDryRun), Boolean(options.preWiredOnly), Boolean(options.dryRunOnly)],
    );
    const number = row.rows[0];
    if (!number) return undefined;
    await db.query(
      `update number_pool set state = 'assigned', last_client_id = $2, held_until = null where id = $1`,
      [number.id, clientId],
    );
    const sid = number.twilio_number_sid || "pre-wired";
    const bundle = number.twilio_bundle_sid || "pre-wired";
    const phoneId = options.copySecrets ? number.xai_phone_id : null;
    const secret = options.copySecrets ? number.xai_webhook_secret_enc : null;
    const existing = await db.query<{ id: string }>(`select id from client_numbers where e164 = $1`, [number.e164]);
    if (existing.rows[0]) {
      await db.query(
        `update client_numbers set client_id = $2, status = 'active', released_at = null, from_pool = true, pool_id = $3,
                twilio_number_sid = $4, twilio_bundle_sid = $5, twilio_trunk_sid = $6,
                xai_phone_id = $7, xai_webhook_secret_enc = $8
         where e164 = $1`,
        [number.e164, clientId, number.id, sid, bundle, number.twilio_trunk_sid, phoneId, secret],
      );
    } else {
      await db.query(
        `insert into client_numbers (client_id, pool_id, e164, number_type, twilio_number_sid, twilio_bundle_sid, twilio_trunk_sid, xai_phone_id, xai_webhook_secret_enc, from_pool, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, 'active')`,
        [clientId, number.id, number.e164, number.number_type, sid, bundle, number.twilio_trunk_sid, phoneId, secret],
      );
    }
    await db.query(
      `insert into audit_log (actor, action, client_id, meta) values ('system:provisioning', 'number_taken', $1, $2::jsonb)`,
      [clientId, JSON.stringify({ e164: number.e164 })],
    );
    return { e164: number.e164, numberSid: sid, trunkSid: number.twilio_trunk_sid };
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

async function activeNumber(
  pool: pg.Pool,
  clientId: string,
): Promise<{ e164: string; sid: string; trunk: string | null; dryRun: boolean; registered: boolean } | undefined> {
  const result = await pool.query<{
    e164: string;
    twilio_number_sid: string;
    twilio_trunk_sid: string | null;
    dry_run: boolean;
    registered: boolean;
  }>(
    // A number copied from the pool says "pre-wired", so the pool row decides where there is one.
    `select n.e164, n.twilio_number_sid, n.twilio_trunk_sid,
            (case when p.id is null then n.twilio_bundle_sid else p.twilio_bundle_sid end) is not distinct from 'dry-run-bundle' as dry_run,
            (n.xai_phone_id is not null and n.xai_webhook_secret_enc is not null) as registered
     from client_numbers n left join number_pool p on p.id = n.pool_id
     where n.client_id = $1 and n.status = 'active' limit 1`,
    [clientId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    e164: row.e164,
    sid: row.twilio_number_sid,
    trunk: row.twilio_trunk_sid,
    dryRun: row.dry_run,
    registered: row.registered,
  };
}

async function loadClient(pool: pg.Pool, clientId: string): Promise<{ status: string; school_name: string | null } | undefined> {
  const result = await pool.query<{ status: string; school_name: string | null }>(
    `select status, school_name from clients where id = $1`,
    [clientId],
  );
  return result.rows[0];
}

export async function markStep(pool: pg.Pool, clientId: string, step: string, status: string, detail: string): Promise<void> {
  await pool.query(
    `insert into provisioning_steps (client_id, step, status, external_id, error, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (client_id, step) do update set status = excluded.status, external_id = excluded.external_id, error = excluded.error, updated_at = now()`,
    [clientId, step, status, status === "done" || status === "skipped" ? detail : null, status === "failed" ? detail : null],
  );
}

export async function block(pool: pg.Pool, deps: ProvisioningDeps, clientId: string, text: string): Promise<void> {
  await transitionClient(pool, { clientId, to: "provisioning_blocked", actor: "system:provisioning", meta: { reason: text } });
  // Grant's Retry then starts with a full set of attempts.
  await pool.query("update provisioning_steps set attempts = 0 where client_id = $1 and step = 'run'", [clientId]);
  const to = (deps.config ?? receptionistConfig).adminEmail;
  if (to && deps.sendMail) await deps.sendMail({ to, subject: `Provisioning stopped for ${clientId}`, text });
}
