import type pg from "pg";
import { withTransaction } from "../db/pool.js";
import type { ReceptionistMail } from "../runtime.js";

/** Save an email in the caller's transaction, so it exists only if the change it reports does. */
export async function queueMail(db: pg.Pool | pg.PoolClient, message: ReceptionistMail): Promise<void> {
  await db.query("insert into email_outbox (message) values ($1::jsonb)", [JSON.stringify(message)]);
}

/**
 * Send what is due. A sent email is deleted, as it can hold a sign-in link. A failed one waits
 * longer each time and does not stop the others. Anything a week old is dropped.
 */
export async function flushOutbox(pool: pg.Pool, send: (message: ReceptionistMail) => Promise<void>): Promise<void> {
  const dropped = await pool.query("delete from email_outbox where created_at < now() - interval '7 days'");
  if (dropped.rowCount) console.error("[outbox] gave up on emails", dropped.rowCount);
  // Bounded, so one run cannot go on for ever while new mail arrives.
  for (let i = 0; i < 100; i += 1) {
    const found = await withTransaction(pool, async (db) => {
      const due = await db.query<{ id: string; message: ReceptionistMail }>(
        `select id, message from email_outbox where next_try_at <= now()
         order by created_at limit 1 for update skip locked`,
      );
      const row = due.rows[0];
      if (!row) return false;
      try {
        await send(row.message);
        await db.query("delete from email_outbox where id = $1", [row.id]);
      } catch (err) {
        console.error("[outbox] email not sent", err instanceof Error ? err.name : "error");
        await db.query(
          "update email_outbox set attempts = attempts + 1, next_try_at = now() + (attempts + 1) * interval '5 minutes' where id = $1",
          [row.id],
        );
      }
      return true;
    });
    if (!found) return;
  }
}
