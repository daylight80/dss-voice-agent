import pg from "pg";
import { removeConnection } from "../calendar/connections.js";

export const CLIENT_STATUSES = [
  "onboarding",
  "details_submitted",
  "provisioning",
  "provisioning_blocked",
  "testing",
  "awaiting_approval",
  "active",
  "paused",
  "payment_failed",
  "cancelling",
  "rejected",
  "closed",
] as const;

export type ClientStatus = (typeof CLIENT_STATUSES)[number];

/**
 * Legal moves from section 6.3. Anything else is an error.
 * rejected has no onward move in that list; closing a rejected client is a
 * later admin action and is intentionally not allowed here.
 */
const TRANSITIONS: Record<ClientStatus, readonly ClientStatus[]> = {
  onboarding: ["details_submitted", "closed"],
  details_submitted: ["provisioning", "closed"],
  provisioning: ["provisioning_blocked", "testing", "closed"],
  provisioning_blocked: ["provisioning", "closed"],
  testing: ["awaiting_approval", "provisioning_blocked", "closed"],
  awaiting_approval: ["active", "provisioning", "rejected", "closed"],
  active: ["paused", "payment_failed", "cancelling"],
  paused: ["active", "closed"],
  payment_failed: ["active", "paused", "cancelling"],
  cancelling: ["closed", "active"],
  rejected: [],
  closed: [],
};

export class InvalidTransitionError extends Error {
  readonly from: ClientStatus;
  readonly to: ClientStatus;

  constructor(from: ClientStatus, to: ClientStatus) {
    super(`Cannot change client status from ${from} to ${to}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: ClientStatus, to: ClientStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Move a client and write audit_log. An illegal move is written to audit_log
 * after the attempt is rolled back, so the status does not change and the
 * audit row is kept. applyTransition is for a transaction the caller owns.
 */
export async function applyTransition(
  db: pg.Pool | pg.PoolClient,
  input: { clientId: string; to: ClientStatus; actor: string; meta?: Record<string, unknown> },
): Promise<void> {
  const found = await db.query<{ status: ClientStatus }>(
    "select status from clients where id = $1 for update",
    [input.clientId],
  );
  const row = found.rows[0];
  if (!row) throw new Error("Client not found");
  if (!canTransition(row.status, input.to)) throw new InvalidTransitionError(row.status, input.to);
  await db.query("update clients set status = $2, updated_at = now() where id = $1", [input.clientId, input.to]);
  // A closed school keeps no calendar access. The revoke runs behind, so the transaction is not held open.
  if (input.to === "closed") await removeConnection(db, input.clientId, { actor: input.actor, wait: false, forgetCalendars: true });
  await db.query(
    `insert into audit_log (actor, action, client_id, meta) values ($1, 'status_transition', $2, $3::jsonb)`,
    [input.actor, input.clientId, JSON.stringify({ from: row.status, to: input.to, ...(input.meta ?? {}) })],
  );
}

export async function transitionClient(
  pool: pg.Pool,
  input: { clientId: string; to: ClientStatus; actor: string; meta?: Record<string, unknown> },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await applyTransition(client, input);
    await client.query("commit");
  } catch (err) {
    try {
      await client.query("rollback");
    } catch {
      // Already finished.
    }
    if (err instanceof InvalidTransitionError) {
      await pool.query(
        `insert into audit_log (actor, action, client_id, meta) values ($1, 'invalid_status_transition', $2, $3::jsonb)`,
        [input.actor, input.clientId, JSON.stringify({ from: err.from, to: err.to })],
      );
    }
    throw err;
  } finally {
    client.release();
  }
}
