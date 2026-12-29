import type pg from "pg";
import { receptionistConfig } from "../config.js";
import { heldBackFromLive } from "./mode.js";
import { block, runProvisioning, type ProvisioningDeps } from "./run.js";
import { checkTestCall, startTestCall } from "./test-call.js";

const MAX_ATTEMPTS = 5;

/** Provisions, then tests. Used by the onboarding form and the admin retry button. */
export async function provisionAndTest(pool: pg.Pool, clientId: string, deps: ProvisioningDeps): Promise<void> {
  await runProvisioning(pool, clientId, deps);
  await startTestCall(pool, clientId, deps);
}

/**
 * The live run's scheduled job: finishes interrupted runs and reads test calls.
 * A run is resumed only if it started and did not finish, so a client sent back
 * for changes waits for Grant.
 */
export async function resumeProvisioning(pool: pg.Pool, deps: ProvisioningDeps): Promise<void> {
  const waiting = await pool.query<{ id: string; status: string; attempts: number | null; test: string | null; error: string | null }>(
    `select c.id, c.status, r.attempts, r.error, t.status as test
     from clients c
     left join provisioning_steps r on r.client_id = c.id and r.step = 'run'
     left join provisioning_steps t on t.client_id = c.id and t.step = 'test_call'
     where (c.status = 'provisioning' and r.status = 'running') or c.status = 'testing'`,
  );
  for (const client of waiting.rows) {
    try {
      // Skipped silently, before any other action, so the client is left exactly as it was.
      if (await heldBackFromLive(pool, client.id, deps.config ?? receptionistConfig)) continue;
      if (client.status === "testing") {
        if (client.test === "running") await checkTestCall(pool, client.id, deps);
        else await startTestCall(pool, client.id, deps);
      } else if ((client.attempts ?? 0) >= MAX_ATTEMPTS) {
        await block(pool, deps, client.id, `Provisioning failed ${MAX_ATTEMPTS} times. Last error: ${client.error}`);
      } else {
        await provisionAndTest(pool, client.id, deps);
      }
    } catch (err) {
      console.error("[provisioning]", client.id, err instanceof Error ? err.message : "error");
    }
  }
}
