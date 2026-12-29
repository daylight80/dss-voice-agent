import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { createApp } from "../../src/index.js";
import { deleteSchool } from "../../src/receptionist/admin/delete-school.js";
import { issueAdminLink } from "../../src/receptionist/admin/pages.js";
import { insertClient } from "../../src/receptionist/clients/repo.js";
import { createAppSession } from "../../src/receptionist/companion/auth.js";
import { databaseSkip, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

async function school(pool: pg.Pool, name: string, number: string): Promise<string> {
  const id = await insertClient(pool, { plan: "entry", contactEmail: `${name.toLowerCase()}@school.test` });
  await pool.query(
    "update clients set school_name = $2, contact_name = 'Sam', transfer_number = '+447700900001', facts = '{\"areas\":[\"Sutton\"]}' where id = $1",
    [id, name],
  );
  const call = await pool.query<{ id: string }>(
    `insert into calls (client_id, xai_call_id, from_e164, started_at, purge_after)
     values ($1, $2, '+447700900002', now(), now() + interval '30 days') returning id`,
    [id, `call-${name}`],
  );
  await pool.query(
    `insert into leads (client_id, call_id, type, name, phone, purge_after)
     values ($1, $2, 'lead', 'Pupil', '+447700900002', now() + interval '30 days')`,
    [id, call.rows[0]?.id],
  );
  await pool.query("insert into caller_memory values ($1, '+447700900002', 'Pupil', now())", [id]);
  await pool.query(
    `insert into script_versions (client_id, version, greeting, instructions, facts_snapshot) values ($1, 1, 'Hi', 'x', '{}')`,
    [id],
  );
  await pool.query(
    `insert into usage_periods (client_id, period_start, period_end, allowance_minutes) values ($1, now(), now(), 100)`,
    [id],
  );
  await pool.query("insert into trial_history (email, school_key, client_id) values ($1, $2, $3)", [
    `${name.toLowerCase()}@school.test`,
    `${name.toLowerCase()} sm`,
    id,
  ]);
  const pooled = await pool.query<{ id: string }>(
    `insert into number_pool (e164, number_type, twilio_number_sid, twilio_bundle_sid, state, last_client_id)
     values ($1, 'local', 'sid', 'bundle', 'assigned', $2) returning id`,
    [number, id],
  );
  await pool.query(
    `insert into client_numbers (client_id, pool_id, e164, twilio_number_sid, twilio_bundle_sid, status)
     values ($1, $2, $3, 'sid', 'bundle', 'active')`,
    [id, pooled.rows[0]?.id, number],
  );
  await createAppSession(pool, id, new Date());
  return id;
}

/** Every table with a client_id that still holds rows for this school, so a new table cannot be missed. */
async function tablesHolding(pool: pg.Pool, id: string): Promise<string[]> {
  const tables = await pool.query<{ table_name: string }>(
    "select table_name from information_schema.columns where table_schema = current_schema() and column_name = 'client_id' order by 1",
  );
  const holding: string[] = [];
  for (const { table_name } of tables.rows) {
    const found = await pool.query(`select 1 from ${table_name} where client_id = $1 limit 1`, [id]);
    if (found.rowCount) holding.push(table_name);
  }
  return holding;
}

const one = async (pool: pg.Pool, sql: string, id: string) => (await pool.query(sql, [id])).rows[0];

test("deleting a school removes its data, keeps billing and the trial email, and leaves others alone", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha", "+447700900100");
    const other = await school(pool, "Beta", "+447700900101");
    const before = await tablesHolding(pool, other);

    assert.equal((await deleteSchool(pool, { clientId: id, confirm: "alpha", actor: "grant" })).ok, false);
    await pool.query("update clients set status = 'active' where id = $1", [id]);
    assert.equal((await deleteSchool(pool, { clientId: id, confirm: "Alpha", actor: "grant" })).ok, false);
    await pool.query("update clients set stripe_subscription_id = 'sub_1', subscription_status = 'canceled' where id = $1", [id]);
    assert.equal((await deleteSchool(pool, { clientId: id, confirm: "Alpha", actor: "grant" })).ok, true);

    assert.deepEqual(await tablesHolding(pool, id), ["audit_log", "client_numbers", "trial_history", "usage_periods"]);
    assert.deepEqual(await tablesHolding(pool, other), before);
    assert.deepEqual(
      await one(pool, "select status::text, school_name, contact_name, transfer_number, facts from clients where id = $1", id),
      { status: "closed", school_name: null, contact_name: null, transfer_number: null, facts: {} },
    );
    assert.deepEqual(await one(pool, "select email, school_key from trial_history where client_id = $1", id), {
      email: "alpha@school.test",
      school_key: null,
    });
    assert.deepEqual(await one(pool, "select state from number_pool where last_client_id = $1", id), { state: "available" });
  });
});

test("a failed deletion changes nothing", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha", "+447700900100");
    const before = await tablesHolding(pool, id);
    await pool.query(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`);
    await pool.query("create trigger refuse before delete on script_versions for each row execute procedure refuse()");
    await assert.rejects(deleteSchool(pool, { clientId: id, confirm: "Alpha", actor: "grant" }));
    assert.deepEqual(await tablesHolding(pool, id), before);
  });
});

test("the admin page deletes only when the name is typed", { skip: databaseSkip }, async () => {
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "grant@dss.test";
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha", "+447700900100");
    const server = createApp({ receptionist: { enabled: true, pool, encryptionKey: testEncryptionKey() } }).listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const link = await issueAdminLink(pool, "grant@dss.test", new Date());
      const opened = await fetch(`${base}/amber/admin/magic?t=${encodeURIComponent(link!)}`, { method: "POST", redirect: "manual" });
      const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0] as string;
      const page = await (await fetch(`${base}/amber/admin/clients/${id}`, { headers: { cookie } })).text();
      assert.match(page, /Type Alpha to confirm/);
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
      const submit = (confirm: string) =>
        fetch(`${base}/amber/admin/clients/${id}`, {
          method: "POST",
          redirect: "manual",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ csrf, action: "delete_school", confirm }),
        });
      assert.equal((await submit("wrong")).status, 400);
      assert.equal((await submit("Alpha")).status, 303);
      assert.equal((await one(pool, "select status::text from clients where id = $1", id)).status, "closed");
    } finally {
      server.close();
    }
  });
  if (saved === undefined) delete process.env.ADMIN_EMAIL;
  else process.env.ADMIN_EMAIL = saved;
});

test("a school on a protected live number cannot be deleted", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const id = await school(pool, "Alpha", "+441737301674");
    await pool.query("update clients set stripe_subscription_id = 'sub_1', subscription_status = 'canceled' where id = $1", [id]);
    const result = await deleteSchool(pool, { clientId: id, confirm: "Alpha", actor: "grant" });
    assert.deepEqual(result, { ok: false, error: "This school uses a protected live number and cannot be deleted here." });
  });
});
