import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPool } from "../../src/receptionist/db/pool.js";
import { migrate, runStartupMigrations } from "../../src/receptionist/db/migrate.js";
import { activeNumberForClient, insertClient, insertClientNumber, secretCiphertext } from "../../src/receptionist/clients/repo.js";
import { databaseSkip, databaseUrl, testEncryptionKey, withSchema } from "../helpers/receptionist.js";

const TABLES = [
  "clients",
  "client_numbers",
  "number_pool",
  "script_versions",
  "calls",
  "leads",
  "usage_periods",
  "topups",
  "caller_memory",
  "provisioning_steps",
  "approvals",
  "magic_links",
  "sessions",
  "stripe_events",
  "trial_history",
  "audit_log",
  "scan_runs",
  "scan_pages",
  "scan_facts",
  "call_transcripts",
  "client_push_tokens",
  "client_app_sessions",
  "live_calls",
  "schema_migrations",
];

test("migrations apply on an empty database and are idempotent", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const again = await migrate(pool);
    assert.deepEqual(again, []);
    const recorded = await pool.query<{ n: number }>("select count(*)::int as n from schema_migrations");
    assert.equal(recorded.rows[0].n, 16);
    const found = await pool.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = current_schema() and c.relkind = 'r'`,
    );
    const names = new Set(found.rows.map((row) => row.relname));
    for (const table of TABLES) assert.equal(names.has(table), true, table);
    assert.equal(found.rows.every((row) => row.relrowsecurity), true);
    const policies = await pool.query<{ n: number }>(
      "select count(*)::int as n from pg_policies where schemaname = current_schema()",
    );
    assert.equal(policies.rows[0].n, 0);
    const indexes = await pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = current_schema()",
    );
    const defs = indexes.rows.map((row) => row.indexdef).join("\n");
    assert.match(defs, /calls.*client_id/s);
    assert.match(defs, /leads.*client_id/s);
    assert.match(defs, /scan_facts.*client_id/s);
  });
});

test("row level security hides rows from a role with no policy", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    await pool.query(`
      do $$ begin
        create role amber_rls_probe;
      exception when duplicate_object then null;
      end $$;
    `);
    const schema = await pool.query<{ name: string }>("select current_schema() as name");
    const name = schema.rows[0].name;
    await pool.query(`grant usage on schema ${name} to amber_rls_probe`);
    await pool.query(`grant select on clients to amber_rls_probe`);
    await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local role amber_rls_probe");
      const seen = await client.query<{ n: number }>("select count(*)::int as n from clients");
      assert.equal(seen.rows[0].n, 0);
      await client.query("rollback");
    } finally {
      client.release();
    }
  });
});

test("webhook secrets round-trip and are not stored in plaintext", { skip: databaseSkip }, async () => {
  await withSchema(async (pool) => {
    const key = testEncryptionKey();
    const secret = "client-webhook-secret-value";
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const clientId = await insertClient(pool, { plan: "entry", contactEmail: "sam@alpha.test" });
      const numberId = await insertClientNumber(pool, {
        clientId,
        e164: "+441737000111",
        webhookSecret: secret,
        encryptionKey: key,
      });
      const stored = await secretCiphertext(pool, numberId);
      assert.ok(stored);
      assert.equal(stored?.includes(secret), false);
      const loaded = await activeNumberForClient(pool, clientId, key);
      assert.equal(loaded?.webhookSecret, secret);
    } finally {
      console.log = original;
    }
    assert.equal(logs.some((line) => line.includes(secret)), false);
  });
});

test("a failed migration leaves the previous schema and the process exits non-zero", { skip: databaseSkip }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amber-migrate-"));
  await fs.writeFile(path.join(dir, "001_ok.sql"), "create table kept_marker (id int primary key);");
  await fs.writeFile(
    path.join(dir, "002_bad.sql"),
    "create table dropped_marker (id int primary key); select * from no_such_relation;",
  );
  const url = databaseUrl();
  const schema = `amber_${Date.now().toString(16)}`;
  const admin = createPool(url);
  const pool = createPool(url, { searchPath: schema, max: 2 });
  try {
    await admin.query(`create schema ${schema}`);
    await assert.rejects(() => migrate(pool, dir));
    const kept = await pool.query<{ name: string | null }>("select to_regclass('kept_marker') as name");
    const dropped = await pool.query<{ name: string | null }>("select to_regclass('dropped_marker') as name");
    assert.ok(kept.rows[0].name);
    assert.equal(dropped.rows[0].name, null);
    await assert.rejects(
      () => runStartupMigrations(pool, { directory: dir, exit: (code) => { throw new Error(`exit ${code}`); } }),
      /exit 1/,
    );
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
