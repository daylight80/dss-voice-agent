/**
 * Needs a real Postgres in TEST_DATABASE_URL (see docker-compose.test.yml).
 * Each test uses its own schema and drops it afterwards.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decryptSecret, encryptSecret } from "../../src/receptionist/db/crypto.js";
import { migrate } from "../../src/receptionist/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../../src/receptionist/db/pool.js";

const url = process.env.TEST_DATABASE_URL?.trim();
const skip = url ? false : "TEST_DATABASE_URL is not set, so database tests are skipped";

const TABLES = [
  "approvals", "audit_log", "caller_memory", "calls", "client_numbers", "clients", "leads", "magic_links",
  "provisioning_steps", "schema_migrations", "script_versions", "sessions", "stripe_events", "topups", "usage_periods",
];

async function inFreshSchema(fn: (pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const schema = `t_${crypto.randomBytes(6).toString("hex")}`;
  const admin = createPool(url!);
  await admin.query(`create schema ${schema}`);
  const pool = createPool(url!, { options: `-c search_path=${schema}` });
  try {
    await fn(pool, schema);
  } finally {
    await pool.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

async function tablesIn(pool: Pool, schema: string): Promise<string[]> {
  const rows = await pool.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = $1 order by table_name",
    [schema],
  );
  return rows.rows.map((row) => row.table_name);
}

test("migrations build every table once and do nothing on a second run", { skip }, async () => {
  await inFreshSchema(async (pool, schema) => {
    assert.deepEqual(await migrate(pool), ["001_init.sql"]);
    assert.deepEqual(await tablesIn(pool, schema), TABLES);
    assert.deepEqual(await migrate(pool), []);
  });
});

test("two instances starting together apply each migration once", { skip }, async () => {
  await inFreshSchema(async (pool) => {
    const [a, b] = await Promise.all([migrate(pool), migrate(pool)]);
    assert.equal(a.length + b.length, 1);
  });
});

test("a failed migration leaves the earlier schema as it was", { skip }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amber-mig-"));
  await fs.writeFile(path.join(dir, "001_good.sql"), "create table good (id int);");
  await fs.writeFile(path.join(dir, "002_bad.sql"), "create table half (id int); select nonsense from nowhere;");
  try {
    await inFreshSchema(async (pool, schema) => {
      await assert.rejects(migrate(pool, dir), /002_bad\.sql failed/);
      assert.deepEqual(await tablesIn(pool, schema), ["good", "schema_migrations"]);
      const applied = await pool.query("select name from schema_migrations");
      assert.deepEqual(applied.rows.map((row) => row.name), ["001_good.sql"]);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a webhook secret is stored encrypted, and a failed transaction writes nothing", { skip }, async () => {
  await inFreshSchema(async (pool) => {
    await migrate(pool);
    const key = crypto.randomBytes(32);
    const plain = `fake-webhook-secret-${crypto.randomUUID()}`;
    await withTransaction(pool, async (db) => {
      const client = await db.query<{ id: string }>(
        "insert into clients (plan, contact_email) values ('entry', 'test@example.test') returning id",
      );
      await db.query(
        "insert into client_numbers (client_id, e164, twilio_number_sid, twilio_bundle_sid, xai_webhook_secret_enc) values ($1, '+447000000000', 'fake', 'fake', $2)",
        [client.rows[0].id, encryptSecret(plain, key)],
      );
    });
    const row = await pool.query<{ xai_webhook_secret_enc: string }>("select xai_webhook_secret_enc from client_numbers");
    assert.equal(row.rows[0].xai_webhook_secret_enc.includes(plain), false);
    assert.equal(decryptSecret(row.rows[0].xai_webhook_secret_enc, key), plain);

    await assert.rejects(
      withTransaction(pool, async (db) => {
        await db.query("insert into clients (plan, contact_email) values ('entry', 'second@example.test')");
        throw new Error("stop");
      }),
      /stop/,
    );
    const count = await pool.query<{ n: string }>("select count(*) as n from clients");
    assert.equal(count.rows[0].n, "1");
  });
});
