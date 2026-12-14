import pg from "pg";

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
  onboarding: ["details_submitted"],
  details_submitted: ["provisioning"],
  provisioning: ["provisioning_blocked", "testing"],
  provisioning_blocked: ["provisioning"],
  testing: ["awaiting_approval"],
  awaiting_approval: ["active", "provisioning", "rejected"],
  active: ["paused", "payment_failed", "cancelling"],
  paused: ["active"],
  payment_failed: ["active", "paused"],
  cancelling: ["closed"],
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
 * in its own statement, then thrown, so the status does not change and the
 * audit row is kept.
 */
export async function transitionClient(
  pool: pg.Pool,
  input: { clientId: string; to: ClientStatus; actor: string; meta?: Record<string, unknown> },
): Promise<void> {
  const client = await pool.connect();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    client.release();
  };
  try {
    await client.query("begin");
    const found = await client.query<{ status: ClientStatus }>(
      "select status from clients where id = $1 for update",
      [input.clientId],
    );
    const row = found.rows[0];
    if (!row) {
      await client.query("rollback");
      throw new Error("Client not found");
    }
    if (!canTransition(row.status, input.to)) {
      await client.query("rollback");
      release();
      await pool.query(
        `insert into audit_log (actor, action, client_id, meta)
         values ($1, 'invalid_status_transition', $2, $3::jsonb)`,
        [input.actor, input.clientId, JSON.stringify({ from: row.status, to: input.to })],
      );
      throw new InvalidTransitionError(row.status, input.to);
    }
    await client.query("update clients set status = $2, updated_at = now() where id = $1", [
      input.clientId,
      input.to,
    ]);
    await client.query(
      `insert into audit_log (actor, action, client_id, meta)
       values ($1, 'status_transition', $2, $3::jsonb)`,
      [
        input.actor,
        input.clientId,
        JSON.stringify({ from: row.status, to: input.to, ...(input.meta ?? {}) }),
      ],
    );
    await client.query("commit");
  } catch (err) {
    if (!(err instanceof InvalidTransitionError) && !(err instanceof Error && err.message === "Client not found")) {
      try {
        await client.query("rollback");
      } catch {
        // Already finished.
      }
    }
    throw err;
  } finally {
    release();
  }
}
