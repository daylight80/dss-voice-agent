/** The one place a client's status changes. */

import { withTransaction, type Pool, type PoolClient } from "../db/pool.js";
import type { ClientStatus } from "./repo.js";

const ALLOWED: Record<ClientStatus, readonly ClientStatus[]> = {
  onboarding: ["details_submitted"],
  details_submitted: ["provisioning"],
  provisioning: ["provisioning_blocked", "testing"],
  provisioning_blocked: ["provisioning"],
  testing: ["awaiting_approval", "provisioning_blocked"],
  awaiting_approval: ["active", "provisioning", "rejected"],
  active: ["paused", "payment_failed", "cancelling"],
  paused: ["active"],
  payment_failed: ["active", "paused"],
  cancelling: ["active", "payment_failed"],
  rejected: [],
  closed: [],
};

/** A subscription can end at any point, so every status may close. */
export function canTransition(from: ClientStatus, to: ClientStatus): boolean {
  if (from === "closed") return false;
  return to === "closed" || ALLOWED[from].includes(to);
}

/**
 * Move a client to a new status. With `onlyFrom`, any other current status is
 * expected and left alone. A move the rules forbid is refused and logged.
 */
export async function transition(
  pool: Pool,
  clientId: string,
  to: ClientStatus,
  options: { actor: string; onlyFrom?: readonly ClientStatus[] },
): Promise<boolean> {
  return withTransaction(pool, (db) => applyTransition(db, clientId, to, options));
}

/** The same move, as part of a transaction the caller already holds. */
export async function applyTransition(
  db: PoolClient,
  clientId: string,
  to: ClientStatus,
  options: { actor: string; onlyFrom?: readonly ClientStatus[] },
): Promise<boolean> {
  const row = await db.query<{ status: ClientStatus }>("select status from clients where id = $1 for update", [clientId]);
  const from = row.rows[0]?.status;
  if (!from || from === to || (options.onlyFrom && !options.onlyFrom.includes(from))) return false;
  const allowed = canTransition(from, to);
  if (allowed) await db.query("update clients set status = $2, updated_at = now() where id = $1", [clientId, to]);
  await db.query("insert into audit_log (actor, action, client_id, meta) values ($1, $2, $3, $4)", [
    options.actor,
    allowed ? "status_changed" : "status_change_refused",
    clientId,
    JSON.stringify({ from, to }),
  ]);
  return allowed;
}
