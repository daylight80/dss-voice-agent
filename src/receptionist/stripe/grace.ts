/** Pause clients whose failed payment is older than the grace period. */

import { transition } from "../clients/state.js";
import type { Pool } from "../db/pool.js";

export async function pauseOverdue(pool: Pool, graceDays: number, now: Date): Promise<number> {
  const due = await pool.query<{ id: string }>(
    "select id from clients where status = 'payment_failed' and payment_failed_at <= $1",
    [new Date(now.getTime() - graceDays * 86_400_000)],
  );
  let paused = 0;
  for (const { id } of due.rows) {
    if (await transition(pool, id, "paused", { actor: "system", onlyFrom: ["payment_failed"] })) paused += 1;
  }
  return paused;
}
