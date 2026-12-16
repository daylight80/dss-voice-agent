import assert from "node:assert/strict";
import test from "node:test";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { InvalidTransitionError, transitionClient } from "../../src/receptionist/clients/state.js";
import { databaseSkip, withSchema } from "../helpers/receptionist.js";

test("legal status moves are recorded and an illegal move is refused and audited", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await insertClient(pool, { plan: "plan200", contactEmail: "sam@alpha.test" });
    const path = ["details_submitted", "provisioning", "testing", "awaiting_approval", "active"] as const;
    for (const status of path) {
      await transitionClient(pool, { clientId: id, to: status, actor: "system" });
    }
    const active = await pool.query<{ status: string }>("select status from clients where id = $1", [id]);
    assert.equal(active.rows[0].status, "active");
    await transitionClient(pool, { clientId: id, to: "paused", actor: "grant" });
    await transitionClient(pool, { clientId: id, to: "active", actor: "grant" });

    const other = await insertClient(pool, { plan: "entry", contactEmail: "other@alpha.test" });
    await assert.rejects(
      () => transitionClient(pool, { clientId: other, to: "active", actor: "system" }),
      InvalidTransitionError,
    );
    const unchanged = await pool.query<{ status: string }>("select status from clients where id = $1", [other]);
    assert.equal(unchanged.rows[0].status, "onboarding");
    const audit = await pool.query<{ n: number }>(
      "select count(*)::int as n from audit_log where client_id = $1 and action = 'invalid_status_transition'",
      [other],
    );
    assert.equal(audit.rows[0].n, 1);
  });
});
