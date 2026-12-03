/**
 * Work that must finish before the service takes traffic. Does nothing at all
 * while the receptionist module is switched off.
 */

import { receptionistDbConfig, receptionistEnabled, type Env } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool, type Pool } from "./db/pool.js";

export async function startReceptionist(env: Env = process.env): Promise<Pool | undefined> {
  if (!receptionistEnabled(env)) return undefined;
  const { databaseUrl } = receptionistDbConfig(env);
  const pool = createPool(databaseUrl);
  try {
    const ran = await migrate(pool);
    console.log(`[receptionist] database ready, ${ran.length} migration(s) applied`);
    return pool;
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }
}
