import crypto from "node:crypto";
import pg from "pg";
import { createPool } from "../../src/receptionist/db/pool.js";
import { migrate } from "../../src/receptionist/db/migrate.js";

export function databaseUrl(): string {
  return process.env.TEST_DATABASE_URL?.trim() ?? "";
}

/** Pass to node:test `skip` so a machine without Postgres still runs the other tests. */
export const databaseSkip: false | string = databaseUrl()
  ? false
  : "TEST_DATABASE_URL is not set, so database tests are skipped";

export async function withSchema(fn: (pool: pg.Pool) => Promise<void>, directory?: string): Promise<void> {
  const url = databaseUrl();
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  const schema = `amber_${crypto.randomBytes(4).toString("hex")}`;
  const admin = createPool(url);
  const pool = createPool(url, { searchPath: schema, max: 4 });
  try {
    await admin.query(`create schema ${schema}`);
    await migrate(pool, directory);
    await fn(pool);
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
}

export function testEncryptionKey(): Buffer {
  return crypto.randomBytes(32);
}
