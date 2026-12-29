import type pg from "pg";
import type { receptionistConfig } from "../config.js";

export type StartedMode = "dry_run" | "live" | "unknown" | "fresh";

/**
 * The mode a client's provisioning started in. Clients from before the column
 * are read from their history, and nothing is written for them.
 */
export async function startedMode(pool: pg.Pool, clientId: string): Promise<StartedMode> {
  const found = await pool.query<{ mode: StartedMode | null; dry: boolean; live: boolean; history: boolean }>(
    `with steps as (select step, status from provisioning_steps where client_id = $1),
          numbers as (
            select n.status, n.from_pool, n.twilio_bundle_sid, p.twilio_bundle_sid as pool_bundle,
                   p.xai_webhook_secret_enc is not null as pre_wired
            from client_numbers n left join number_pool p on p.id = n.pool_id
            where n.client_id = $1
          )
     select (select provisioning_mode from clients where id = $1) as mode,
            exists (select 1 from steps where (step = 'check_bundle' and status in ('done', 'failed')) or step in ('find_number', 'buy_number'))
              or exists (select 1 from numbers where 'dry-run-bundle' in (twilio_bundle_sid, pool_bundle)) as dry,
            exists (select 1 from steps where step = 'check_bundle' and status = 'skipped')
              or exists (select 1 from numbers where status = 'active' and from_pool and pre_wired) as live,
            exists (select 1 from steps) or exists (select 1 from numbers) as history`,
    [clientId],
  );
  const row = found.rows[0];
  if (row.mode) return row.mode;
  if (row.dry) return "dry_run";
  if (row.live) return "live";
  return row.history ? "unknown" : "fresh";
}

/** True when the service is live but this client did not start live, so it must get no real number or call. */
export async function heldBackFromLive(pool: pg.Pool, clientId: string, config: typeof receptionistConfig): Promise<boolean> {
  if (config.provisioningDryRun) return false;
  const mode = await startedMode(pool, clientId);
  return mode === "dry_run" || mode === "unknown";
}
